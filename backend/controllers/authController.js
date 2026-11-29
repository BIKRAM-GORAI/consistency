const User = require('../models/User');
const Day = require('../models/Day');
const Goal = require('../models/Goal');
const Template = require('../models/Template');
const Achievement = require('../models/Achievement');
const Changelog = require('../models/Changelog');
const Group = require('../models/Group');
const Review = require('../models/Review');
const { cloudinary } = require('../config/cloudinary');
const bcrypt = require('bcrypt');
const { generateToken, generateRefreshToken } = require('../middleware/auth');
const { incrementFailedAttempts, resetFailedAttempts } = require('../middleware/accountLockout');
const admin = require('../config/firebase');
const crypto = require('crypto');
const { sendEmail } = require('../utils/email');
const saltRounds = 10;

/**
 * Helper to build a robust MongoDB query matching exact email or Gmail dot/alias variations
 */
const buildEmailQuery = (rawEmail) => {
  if (!rawEmail || typeof rawEmail !== 'string') return { email: '' };
  const trimmed = rawEmail.toLowerCase().trim();
  const [local, domain] = trimmed.split('@');
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const cleanLocal = local.replace(/\./g, '').split('+')[0];
    const pattern = cleanLocal.split('').map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\.?');
    const regex = new RegExp('^' + pattern + '@(gmail|googlemail)\\.com$', 'i');
    return { $or: [{ email: trimmed }, { email: regex }] };
  }
  return { email: trimmed };
};

/**
 * POST /api/auth/register
 */
const register = async (req, res) => {
  try {
    const { name, greetingName, email, password, username, profilePicture, referralCode: referralCodeUsed } = req.body;
    if (!name || !email || !password || !username || !profilePicture) {
      return res.status(400).json({ message: 'All fields are required' });
    }
    const cleanGreetingName = (typeof greetingName === 'string' && greetingName.trim())
      ? greetingName.trim()
      : (name ? name.trim() : username.toLowerCase().trim());
    const existing = await User.findOne(buildEmailQuery(email));
    if (existing) return res.status(400).json({ message: 'An account already exists with this email. Please log in using your existing account to merge.' });
    const existingUser = await User.findOne({ username: username.toLowerCase().trim() });
    if (existingUser) return res.status(400).json({ message: 'Username already taken' });

    let referrerId = null;
    if (referralCodeUsed) {
      const referrer = await User.findOne({ referralCode: referralCodeUsed.toUpperCase().trim() });
      if (!referrer) {
        return res.status(400).json({ message: 'Invalid referral code' });
      }
      referrerId = referrer._id;
    }

    const { generateUniqueReferralCode } = require('../utils/pointsHelper');
    const referralCode = await generateUniqueReferralCode();

    const hashedPassword = await bcrypt.hash(password, saltRounds);
    let profileUrl = '';
    let profileId = '';
    if (profilePicture && profilePicture.startsWith('data:image')) {
      const result = await cloudinary.uploader.upload(profilePicture, { folder: 'consistency_app_profiles' });
      profileUrl = result.secure_url;
      profileId = result.public_id;
    }

    const clientIp = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim();

    const user = new User({ 
      name, 
      greetingName: cleanGreetingName,
      username: username.toLowerCase().trim(), 
      email: email.toLowerCase().trim(), 
      password: hashedPassword, 
      profilePicture: profileUrl, 
      profilePictureId: profileId,
      referralCode,
      referredBy: referrerId,
      pointsBalance: referrerId ? 200 : 0,
      lastActiveAt: new Date(),
      lastLoginIp: clientIp || null,
      registrationIp: clientIp || null
    });
    const saved = await user.save();

    if (referrerId) {
      const Referral = require('../models/Referral');
      const PointsLedger = require('../models/PointsLedger');
      
      const referral = new Referral({
        referrerId,
        referredId: saved._id,
        referralCode: referralCodeUsed.toUpperCase().trim(),
        streakReached: false,
        rewardReleased: false
      });
      await referral.save();
      
      await PointsLedger.create({
        userId: saved._id,
        points: 200,
        type: 'signup_bonus',
        description: `Welcome bonus for entering referral code ${referralCodeUsed.toUpperCase().trim()}`,
        referenceId: referral._id
      });
    }

    const token = generateToken(saved._id, saved.email);
    const refreshToken = generateRefreshToken(saved._id, saved.email);
    res.status(201).json({ 
      _id: saved._id, 
      name: saved.name, 
      greetingName: saved.greetingName,
      email: saved.email, 
      profilePicture: saved.profilePicture, 
      pointsBalance: saved.pointsBalance || 0,
      referralCode: saved.referralCode,
      showReferralPrompt: !saved.referredBy && !saved.referralPromptDismissed,
      token,
      refreshToken
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

/**
 * POST /api/auth/login
 */
const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne(buildEmailQuery(email));
    if (!user) return res.status(404).json({ message: 'No account found with this email address. Please create an account on the Register page first.' });

    if (user.isBlacklisted) {
      if (!user.blacklistedUntil || new Date(user.blacklistedUntil) > new Date()) {
        const reasonStr = user.blacklistReason ? ` Reason: ${user.blacklistReason}` : '';
        const expiryStr = user.blacklistedUntil ? ` until ${new Date(user.blacklistedUntil).toLocaleDateString()}` : ' permanently';
        return res.status(403).json({ message: `Your account is blacklisted${expiryStr}.${reasonStr}`, isBlacklisted: true, blacklistReason: user.blacklistReason });
      }
      user.isBlacklisted = false;
      await user.save();
      await Group.updateOwnerBlacklistStatus(user._id, false);
    }

    if (!user.password) return res.status(401).json({ message: 'Login via Social Provider instead' });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      await incrementFailedAttempts(user);
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    await resetFailedAttempts(user._id);
    const clientIp = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim();
    user.lastActiveAt = new Date();
    if (clientIp) user.lastLoginIp = clientIp;

    // Generate referral code for existing user if missing
    if (!user.referralCode) {
      const { generateUniqueReferralCode } = require('../utils/pointsHelper');
      user.referralCode = await generateUniqueReferralCode();
    }

    await User.updateOne(
      { _id: user._id },
      { $set: { lastActiveAt: user.lastActiveAt, referralCode: user.referralCode, ...(clientIp ? { lastLoginIp: clientIp } : {}) } }
    );
    const token = generateToken(user._id, user.email);
    const refreshToken = generateRefreshToken(user._id, user.email);
    const defaultGreeting = user.username || (user.name ? user.name.split(' ')[0] : '');
    const greetingName = (user.greetingName !== undefined && user.greetingName !== null)
      ? user.greetingName
      : defaultGreeting;
    res.json({ 
      _id: user._id, 
      name: user.name, 
      email: user.email, 
      profilePicture: user.profilePicture, 
      username: user.username, 
      greetingName,
      currentStreak: user.currentStreak || 0, 
      highestStreak: user.highestStreak || 0, 
      pointsBalance: user.pointsBalance || 0,
      referralCode: user.referralCode,
      showReferralPrompt: !user.referredBy && !user.referralPromptDismissed,
      token,
      refreshToken
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

/**
 * POST /api/auth/oauth-login
 */
const oauthLogin = async (req, res) => {
  try {
    const { idToken, email, name, provider, uid, mode } = req.body;
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    if (decodedToken.uid !== uid) return res.status(401).json({ message: 'Invalid token' });

    const rawEmail = email || decodedToken.email;
    if (!rawEmail) {
      return res.status(400).json({ message: 'Email address is required from your social provider. Please make your email public in account settings.' });
    }

    const normalizedEmail = rawEmail.toLowerCase().trim();
    let user = await User.findOne(buildEmailQuery(rawEmail));
    const googlePhotoUrl = decodedToken.picture;

    if (user && user.isBlacklisted) {
      if (!user.blacklistedUntil || new Date(user.blacklistedUntil) > new Date()) {
        const reasonStr = user.blacklistReason ? ` Reason: ${user.blacklistReason}` : '';
        const expiryStr = user.blacklistedUntil ? ` until ${new Date(user.blacklistedUntil).toLocaleDateString()}` : ' permanently';
        return res.status(403).json({ message: `Your account is blacklisted${expiryStr}.${reasonStr}`, isBlacklisted: true, blacklistReason: user.blacklistReason });
      }
      user.isBlacklisted = false;
      await user.save();
      await Group.updateOwnerBlacklistStatus(user._id, false);
    }

    const clientIp = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim();

    if (user) {
      // If user exists and request is from Register page, block registration and prompt user to login
      if (mode === 'register') {
        return res.status(400).json({
          message: 'An account already exists with this email address. Please log in on the Login page instead.'
        });
      }

      const providerExists = user.authProviders.some(p => p.provider === provider);
      if (!providerExists) {
        user.authProviders.push({ provider, uid });
      }
      user.isEmailVerified = true;
      user.lastActiveAt = new Date();
      if (clientIp) user.lastLoginIp = clientIp;
      
      // If the existing user doesn't have a profile picture set yet, import and compress it from Google
      if (!user.profilePicture && googlePhotoUrl) {
        try {
          const result = await cloudinary.uploader.upload(googlePhotoUrl, {
            folder: 'consistency_app_profiles',
            transformation: [
              { width: 150, height: 150, crop: 'fill', quality: 'auto', fetch_format: 'auto' }
            ]
          });
          user.profilePicture = result.secure_url;
          user.profilePictureId = result.public_id;
        } catch (cloudinaryErr) {
          console.error('Error uploading Google profile photo to Cloudinary:', cloudinaryErr);
          // Fallback to raw Google photo URL if Cloudinary upload fails
          user.profilePicture = googlePhotoUrl;
        }
      }
      await user.save();
    } else {
      // Unless request explicitly comes from Register page (mode === 'register'), NEVER create a new account!
      if (mode !== 'register') {
        return res.status(404).json({
          message: 'No account found with this email address. Please create an account on the Register page first.'
        });
      }

      user = new User({ 
        name: name || 'User', 
        email: normalizedEmail, 
        authProviders: [{ provider, uid }], 
        isEmailVerified: true,
        lastActiveAt: new Date(),
        lastLoginIp: clientIp || null,
        registrationIp: clientIp || null
      });
      
      const { generateUniqueReferralCode } = require('../utils/pointsHelper');
      user.referralCode = await generateUniqueReferralCode();

      // Import and compress Google profile photo for new user
      if (googlePhotoUrl) {
        try {
          const result = await cloudinary.uploader.upload(googlePhotoUrl, {
            folder: 'consistency_app_profiles',
            transformation: [
              { width: 150, height: 150, crop: 'fill', quality: 'auto', fetch_format: 'auto' }
            ]
          });
          user.profilePicture = result.secure_url;
          user.profilePictureId = result.public_id;
        } catch (cloudinaryErr) {
          console.error('Error uploading Google profile photo to Cloudinary:', cloudinaryErr);
          // Fallback to raw Google photo URL if Cloudinary upload fails
          user.profilePicture = googlePhotoUrl;
        }
      }
      await user.save();
    }

    // Safety check: ensure existing oauth users get a referral code
    if (!user.referralCode) {
      const { generateUniqueReferralCode } = require('../utils/pointsHelper');
      const generatedCode = await generateUniqueReferralCode();
      await User.updateOne({ _id: user._id }, { $set: { referralCode: generatedCode } });
      user.referralCode = generatedCode;
    }

    const token = generateToken(user._id, user.email);
    const refreshToken = generateRefreshToken(user._id, user.email);
    const defaultGreeting = user.username || (user.name ? user.name.split(' ')[0] : '');
    const greetingName = (user.greetingName !== undefined && user.greetingName !== null)
      ? user.greetingName
      : defaultGreeting;
    res.json({ 
      _id: user._id, 
      name: user.name, 
      email: user.email, 
      profilePicture: user.profilePicture, 
      username: user.username, 
      greetingName,
      currentStreak: user.currentStreak || 0, 
      highestStreak: user.highestStreak || 0, 
      pointsBalance: user.pointsBalance || 0,
      referralCode: user.referralCode,
      showReferralPrompt: !user.referredBy && !user.referralPromptDismissed,
      token,
      refreshToken
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

async function getAchievementPrivacy(req, res) {
  try {
    const user = await User.findById(req.user.userId).select('achievementsPublic');
    res.json({ achievementsPublic: user.achievementsPublic !== false });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
}

async function setAchievementPrivacy(req, res) {
  try {
    const updated = await User.findByIdAndUpdate(req.user.userId, { achievementsPublic: req.body.achievementsPublic }, { new: true });
    res.json({ achievementsPublic: updated.achievementsPublic });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
}

async function getProfileSettings(req, res) {
  try {
    const user = await User.findById(req.user.userId);
    
    // Calculate isPremium exactly like subscriptionController
    const now = new Date();
    const isPremium = user.subscriptionTier === 'premium' && 
      (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > now);

    const defaultGreeting = user.username || (user.name ? user.name.split(' ')[0] : '');
    const greetingName = (user.greetingName !== undefined && user.greetingName !== null)
      ? user.greetingName
      : defaultGreeting;

    res.json({
      name: user.name,
      greetingName: greetingName,
      lastNameChangeAt: user.lastNameChangeAt || null,
      email: user.email,
      username: user.username || '',
      profilePicture: user.profilePicture || '',
      isEmailVerified: user.isEmailVerified === true,
      createdAt: user.createdAt,
      emailVerificationGraceDays: isNaN(parseInt(process.env.EMAIL_VERIFICATION_GRACE_DAYS, 10)) ? 2 : parseInt(process.env.EMAIL_VERIFICATION_GRACE_DAYS, 10),
      emailVerificationFeatureDeploymentDate: process.env.EMAIL_VERIFICATION_FEATURE_DEPLOYMENT_DATE || '2026-06-11',
      lastViewedChangelogAt: user.lastViewedChangelogAt || null,
      emailNotifications: user.emailNotifications !== false,
      achievementsPublic: user.achievementsPublic !== false,
      isPublicProfile: user.isPublicProfile !== false,
      showOnLeaderboard: user.showOnLeaderboard !== false,
      theme: user.theme || 'claymorphism',
      leetcodeUsername: user.leetcodeUsername || null,
      leetcodePendingUsername: user.leetcodePendingUsername || null,
      leetcodeVerificationCode: user.leetcodeVerificationCode || null,
      leetcodeVerificationStatus: user.leetcodeVerificationStatus || 'none',
      leetcodeRetryScheduledAt: user.leetcodeRetryScheduledAt || null,
      leetcodeLastVerifiedAt: user.leetcodeLastVerifiedAt || null,
      leetcodeProfilePicture: user.leetcodeProfilePicture || '',
      leetcodeUsernameChangeCount: user.leetcodeUsernameChangeCount || 0,
      currentStreak: user.currentStreak || 0,
      highestStreak: user.highestStreak || 0,
      mutedGroups: user.mutedGroups || [],
      subscriptionTier: user.subscriptionTier || 'free',
      subscriptionExpiresAt: user.subscriptionExpiresAt || null,
      isPremium: isPremium,
      pointsBalance: user.pointsBalance || 0,
      referralCode: user.referralCode || '',
      showReferralPrompt: !user.referredBy && !user.referralPromptDismissed,
      globalStreakReminderEnabled: user.globalStreakReminderEnabled !== false,
      globalStreakReminderTime: user.globalStreakReminderTime || "21:00",
      globalStreakReminderType: user.globalStreakReminderType || "notification",
      motivationRemindersEnabled: user.motivationRemindersEnabled === true,
      motivationIntervalHours: user.motivationIntervalHours || 3,
      motivationStartTime: user.motivationStartTime || "09:00",
      motivationEndTime: user.motivationEndTime || "21:00",
      leetcodeAutoSync: user.leetcodeAutoSync || false
    });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
}

async function setProfileSettings(req, res) {
  try {
    const user = await User.findById(req.user.userId);
    const { name, greetingName, emailNotifications, isPublicProfile, showOnLeaderboard, theme, profilePicture, newPassword, oldPassword, username, globalStreakReminderEnabled, globalStreakReminderTime, globalStreakReminderType, motivationRemindersEnabled, motivationIntervalHours, motivationStartTime, motivationEndTime, leetcodeAutoSync } = req.body;

    if (typeof greetingName === 'string') {
      user.greetingName = greetingName.trim();
    }

    if (typeof name === 'string' && name.trim() !== '') {
      const cleanName = name.trim();
      if (user.name !== cleanName) {
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
        if (user.lastNameChangeAt && (Date.now() - new Date(user.lastNameChangeAt).getTime() < SEVEN_DAYS_MS)) {
          const msLeft = SEVEN_DAYS_MS - (Date.now() - new Date(user.lastNameChangeAt).getTime());
          const daysLeft = Math.ceil(msLeft / (24 * 60 * 60 * 1000));
          return res.status(400).json({ 
            message: `Name can only be changed once every 7 days. Please wait ${daysLeft} day${daysLeft === 1 ? '' : 's'}.`,
            lastNameChangeAt: user.lastNameChangeAt
          });
        }
        user.name = cleanName;
        user.lastNameChangeAt = new Date();
      }
    }

    if (typeof emailNotifications === 'boolean') user.emailNotifications = emailNotifications;
    if (typeof globalStreakReminderEnabled === 'boolean') user.globalStreakReminderEnabled = globalStreakReminderEnabled;
    if (globalStreakReminderTime !== undefined) user.globalStreakReminderTime = globalStreakReminderTime;
    if (globalStreakReminderType !== undefined) user.globalStreakReminderType = globalStreakReminderType;
    if (typeof motivationRemindersEnabled === 'boolean') user.motivationRemindersEnabled = motivationRemindersEnabled;
    if (typeof motivationIntervalHours === 'number') user.motivationIntervalHours = motivationIntervalHours;
    if (motivationStartTime !== undefined) user.motivationStartTime = motivationStartTime;
    if (motivationEndTime !== undefined) user.motivationEndTime = motivationEndTime;
    if (typeof isPublicProfile === 'boolean') user.isPublicProfile = isPublicProfile;
    if (typeof showOnLeaderboard === 'boolean') user.showOnLeaderboard = showOnLeaderboard;
    if (theme) {
      const isDarkAllowed = String(process.env.ENABLE_DARK_BRUTALIST_THEME).toLowerCase() === 'true';
      if (theme === 'dark' && !isDarkAllowed) {
        user.theme = 'light';
      } else {
        user.theme = theme;
      }
    }

    if (typeof leetcodeAutoSync === 'boolean') {
      user.leetcodeAutoSync = leetcodeAutoSync;
    }

    if (username && username.trim() !== '') {
      const cleanUsername = username.toLowerCase().trim();
      if (user.username && user.username !== cleanUsername) {
        return res.status(400).json({ message: 'Username is locked and cannot be changed' });
      }
      if (!user.username) {
        // Validate format
        const usernameRegex = /^[a-zA-Z0-9_]{4,20}$/;
        if (!usernameRegex.test(cleanUsername)) {
          return res.status(400).json({ message: 'Username must be 4-20 characters long and contain only letters, numbers, and underscores' });
        }
        const existingUser = await User.findOne({ username: cleanUsername });
        if (existingUser && existingUser._id.toString() !== user._id.toString()) {
          return res.status(400).json({ message: 'Username already taken' });
        }
        user.username = cleanUsername;
      }
    }

    if (profilePicture && profilePicture.startsWith('data:image')) {
      if (user.profilePictureId) await cloudinary.uploader.destroy(user.profilePictureId);
      const result = await cloudinary.uploader.upload(profilePicture, { folder: 'consistency_app_profiles' });
      user.profilePicture = result.secure_url;
      user.profilePictureId = result.public_id;
    }

    if (newPassword) {
      const isMatch = await bcrypt.compare(oldPassword, user.password);
      if (!isMatch) return res.status(400).json({ message: 'Incorrect old password' });
      user.password = await bcrypt.hash(newPassword, 10);
    }

    await user.save();
    
    const now = new Date();
    const isPremium = user.subscriptionTier === 'premium' && 
      (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > now);

    res.json({
      message: 'Profile updated',
      name: user.name,
      greetingName: user.greetingName !== undefined && user.greetingName !== null ? user.greetingName : '',
      email: user.email,
      username: user.username || '',
      profilePicture: user.profilePicture || '',
      emailNotifications: user.emailNotifications !== false,
      achievementsPublic: user.achievementsPublic !== false,
      isPublicProfile: user.isPublicProfile !== false,
      showOnLeaderboard: user.showOnLeaderboard !== false,
      theme: user.theme || 'claymorphism',
      leetcodeUsername: user.leetcodeUsername || null,
      leetcodePendingUsername: user.leetcodePendingUsername || null,
      leetcodeVerificationCode: user.leetcodeVerificationCode || null,
      leetcodeVerificationStatus: user.leetcodeVerificationStatus || 'none',
      leetcodeLastVerifiedAt: user.leetcodeLastVerifiedAt || null,
      leetcodeProfilePicture: user.leetcodeProfilePicture || '',
      leetcodeUsernameChangeCount: user.leetcodeUsernameChangeCount || 0,
      currentStreak: user.currentStreak || 0,
      highestStreak: user.highestStreak || 0,
      mutedGroups: user.mutedGroups || [],
      subscriptionTier: user.subscriptionTier || 'free',
      subscriptionExpiresAt: user.subscriptionExpiresAt || null,
      isPremium: isPremium,
      pointsBalance: user.pointsBalance || 0,
      referralCode: user.referralCode || '',
      showReferralPrompt: !user.referredBy && !user.referralPromptDismissed,
      globalStreakReminderEnabled: user.globalStreakReminderEnabled !== false,
      globalStreakReminderTime: user.globalStreakReminderTime || "21:00",
      globalStreakReminderType: user.globalStreakReminderType || "notification",
      motivationRemindersEnabled: user.motivationRemindersEnabled === true,
      motivationIntervalHours: user.motivationIntervalHours || 3,
      motivationStartTime: user.motivationStartTime || "09:00",
      motivationEndTime: user.motivationEndTime || "21:00",
      leetcodeAutoSync: user.leetcodeAutoSync || false
    });
  } catch (err) { res.status(500).json({ message: 'Server error', error: err.message }); }
}

async function uploadProfilePicture(req, res) {
  try {
    const user = await User.findById(req.user.userId);
    if (user.profilePictureId) await cloudinary.uploader.destroy(user.profilePictureId);
    user.profilePicture = req.file.path;
    user.profilePictureId = req.file.filename;
    await user.save();
    res.json({ profilePicture: user.profilePicture });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
}

async function forgotPasswordOtp(req, res) {
  try {
    const { email } = req.body;
    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const otp = crypto.randomInt(100000, 999999).toString();
    user.resetOtp = await bcrypt.hash(otp, 10);
    user.resetOtpExpire = Date.now() + 5 * 60 * 1000;
    await user.save();

    await sendEmail({
      to: user.email,
      subject: 'Password Reset OTP',
      html: `<p>Your OTP is <b>${otp}</b>. Expires in 5 minutes.</p>`
    });
    res.json({ message: 'OTP sent' });
  } catch (err) {
    console.error('forgotPasswordOtp error:', err);
    res.status(500).json({ message: 'Server error', error: err.message });
  }
}

async function validateOtp(req, res) {
  try {
    const { email, otp } = req.body;
    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user || !user.resetOtp) return res.status(400).json({ message: 'Invalid request' });
    if (Date.now() > user.resetOtpExpire) return res.status(400).json({ message: 'OTP expired' });

    const isMatch = await bcrypt.compare(otp.toString(), user.resetOtp);
    if (!isMatch) return res.status(400).json({ message: 'Invalid OTP' });

    res.json({ message: 'OTP valid' });
  } catch (err) {
    console.error('validateOtp error:', err);
    res.status(500).json({ message: 'Server error', error: err.message });
  }
}

async function resetPassword(req, res) {
  try {
    const { email, otp, newPassword } = req.body;
    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user || Date.now() > user.resetOtpExpire) return res.status(400).json({ message: 'Invalid or expired OTP' });

    const isMatch = await bcrypt.compare(otp.toString(), user.resetOtp);
    if (!isMatch) return res.status(400).json({ message: 'Invalid OTP' });

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetOtp = undefined;
    user.resetOtpExpire = undefined;
    await user.save();
    res.json({ message: 'Password reset successful' });
  } catch (err) {
    console.error('resetPassword error:', err);
    res.status(500).json({ message: 'Server error', error: err.message });
  }
}

async function deleteAccount(req, res) {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const { deletionReason } = req.body || {};
    const cleanReason = deletionReason ? String(deletionReason).trim() : '';
    
    let rawIp = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim();
    let clientIp = rawIp;
    if (rawIp === '::1' || rawIp === '::ffff:127.0.0.1' || rawIp === '127.0.0.1') {
      clientIp = '127.0.0.1 (Localhost / IPv6 Loopback ::1)';
    }
    
    const userAgentStr = String(req.headers['user-agent'] || '');
    const safeUsername = user.username || (user.email ? user.email.split('@')[0] : 'user');

    // 1. Create permanent DeletedUserLog archive record (never blocks deletion)
    try {
      const DeletedUserLog = require('../models/DeletedUserLog');
      await DeletedUserLog.create({
        userId: user._id.toString(),
        name: user.name || '',
        username: safeUsername,
        email: user.email || '',
        deletionReason: cleanReason,
        accountCreatedAt: user.createdAt || (user._id ? user._id.getTimestamp() : null),
        deletedAt: new Date(),
        currentStreak: user.currentStreak || 0,
        highestStreak: user.highestStreak || 0,
        isPremium: user.subscriptionTier === 'premium',
        ipAddress: clientIp,
        userAgent: userAgentStr
      });
    } catch (logErr) {
      console.error('Failed to create DeletedUserLog on deleteAccount:', logErr);
    }

    // 2. Send SMTP Email notification alert to Admin
    const adminRecipient = process.env.ADMIN_OTP_RECIPIENT_EMAIL || process.env.ADMIN_EMAIL || process.env.GMAIL_EMAIL;
    if (adminRecipient) {
      try {
        const { sendEmail } = require('../utils/email');
        const formattedCreatedDate = user.createdAt ? new Date(user.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : 'N/A';
        const formattedDeletedDate = new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

        sendEmail({
          to: adminRecipient,
          subject: `🚨 Account Deleted: @${safeUsername} (${user.email})`,
          html: `
            <div style="font-family: 'Space Grotesk', Arial, sans-serif; padding: 24px; color: #111; max-width: 600px; margin: 0 auto; border: 3px solid #000; border-radius: 12px; background: #ffffff;">
              <div style="background: #ef4444; color: #ffffff; padding: 16px 20px; border-radius: 8px; font-weight: 900; font-size: 18px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 20px; border: 2px solid #000;">
                🚨 Permanent Account Deletion Notice
              </div>
              
              <p style="font-size: 14px; font-weight: 700; color: #333; margin-bottom: 20px;">
                User <strong>@${safeUsername}</strong> has explicitly deleted their account from Consistency Tracker.
              </p>

              <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 13px;">
                <tr style="background: #f8fafc;"><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">Full Name:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700;">${user.name || 'N/A'}</td></tr>
                <tr><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">Username:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700;">@${safeUsername}</td></tr>
                <tr style="background: #f8fafc;"><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">Email:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700;">${user.email}</td></tr>
                <tr><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">User ID:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700; font-family: monospace;">${user._id}</td></tr>
                <tr style="background: #f8fafc;"><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">Account Created:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700;">${formattedCreatedDate}</td></tr>
                <tr><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">Deleted At:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700; color: #ef4444;">${formattedDeletedDate}</td></tr>
                <tr style="background: #f8fafc;"><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">Streaks:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700;">Current: ${user.currentStreak || 0} 🔥 | Highest: ${user.highestStreak || 0} 🏆</td></tr>
                <tr><td style="padding: 10px; border: 1.5px solid #000; font-weight: 800; text-transform: uppercase;">IP Address:</td><td style="padding: 10px; border: 1.5px solid #000; font-weight: 700; font-family: monospace;">${clientIp}</td></tr>
              </table>

              <div style="padding: 16px; background: rgba(239, 68, 68, 0.08); border-left: 5px solid #ef4444; border-radius: 8px; border: 1.5px solid #000;">
                <h4 style="margin: 0 0 8px 0; color: #b91c1c; font-size: 13px; font-weight: 900; text-transform: uppercase;">Feedback / Reason Provided by User:</h4>
                <p style="margin: 0; font-size: 13.5px; font-style: italic; white-space: pre-wrap; color: #111; line-height: 1.4;">${cleanReason || '(No feedback or reason provided)'}</p>
              </div>

              <p style="margin-top: 20px; font-size: 11px; color: #64748b; text-align: center; text-transform: uppercase; font-weight: 800;">
                Consistency Audit Trail System • Log ID: ${user._id}
              </p>
            </div>
          `
        }).catch(e => console.error('Failed to send admin deletion email alert:', e));
      } catch (emailErr) {
        console.error('Failed to generate admin deletion email:', emailErr);
      }
    }

    // 3. Cleanup social data (friendships, requests) and DMs in Firestore before account deletion
    try {
      const { cleanupUserSocialData } = require('../utils/firestoreSync');
      await cleanupUserSocialData(userId);
    } catch (socialErr) {
      console.error('Failed to cleanup user social data:', socialErr);
    }

    await Day.deleteMany({ userId });
    await Goal.deleteMany({ userId });
    await Template.deleteMany({ userId });

    // Clean up all achievements and their Cloudinary photos
    try {
      const userAchs = await Achievement.find({ userId });
      if (userAchs && userAchs.length > 0) {
        const { deleteFromAchievementCloudinary } = require('../config/cloudinary');
        for (const ach of userAchs) {
          if (ach.photos && ach.photos.length > 0) {
            for (const p of ach.photos) {
              const idOrUrl = p.publicId || p.url;
              if (idOrUrl) await deleteFromAchievementCloudinary(idOrUrl).catch(() => {});
            }
          }
        }
      }
    } catch (achErr) {
      console.warn('Failed to clean achievement photos during deletion:', achErr);
    }
    await Achievement.deleteMany({ userId });
    await Group.updateMany({ members: userId }, { $pull: { members: userId } });
    await User.findByIdAndDelete(userId);

    if (user.profilePictureId) {
      try {
        await cloudinary.uploader.destroy(user.profilePictureId);
      } catch (cloudErr) {
        console.warn('Failed to delete profile picture from Cloudinary:', cloudErr);
      }
    }
    
    res.json({ message: 'Account deleted successfully' });
  } catch (err) { 
    console.error('Error deleting account:', err);
    res.status(500).json({ message: 'Server error' }); 
  }
}

async function getFirebaseToken(req, res) {
  try {
    const token = await admin.auth().createCustomToken(req.user.userId.toString());
    res.json({ token });
  } catch (err) { res.status(500).json({ message: 'Firebase error' }); }
}

async function getMediaUploadLimit(req, res) {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);

    let imageCount = user.imageUploadCount || 0;
    let audioCount = user.audioUploadCount || 0;
    let audioFileCount = user.audioFileUploadCount || 0;
    let reset = user.mediaResetTime || now;

    if (reset < oneHourAgo) {
      imageCount = 0;
      audioCount = 0;
      audioFileCount = 0;
      reset = now;
    }

    const isPremium = user.subscriptionTier === 'premium' && 
      (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > now);

    let maxImage = parseInt(process.env.CHAT_IMAGE_LIMIT, 10) || 20;
    let maxAudio = parseInt(process.env.CHAT_AUDIO_LIMIT, 10) || 20;
    let maxAudioFile = parseInt(process.env.CHAT_AUDIO_FILE_LIMIT, 10) || 5;

    if (isPremium) {
      maxImage += parseInt(process.env.PREMIUM_ADDITIONAL_CHAT_IMAGE_LIMIT, 10) || 10;
      maxAudio += parseInt(process.env.PREMIUM_ADDITIONAL_CHAT_AUDIO_LIMIT, 10) || 10;
      maxAudioFile += parseInt(process.env.PREMIUM_ADDITIONAL_CHAT_AUDIO_FILE_LIMIT, 10) || 5;
    }

    res.json({
      imageLimit: maxImage,
      audioLimit: maxAudio,
      audioFileLimit: maxAudioFile,
      imageRemaining: Math.max(0, maxImage - imageCount),
      audioRemaining: Math.max(0, maxAudio - audioCount),
      audioFileRemaining: Math.max(0, maxAudioFile - audioFileCount),
      resetTime: new Date(reset.getTime() + 60 * 60 * 1000)
    });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
}

async function getChangelogList(req, res) {
  try {
    const changelogs = await Changelog.find().sort({ createdAt: -1 });
    res.json(changelogs);
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
}

async function markChangelogViewed(req, res) {
  try {
    const userId = req.user.userId;
    const latestChangelog = await Changelog.findOne({}).sort({ createdAt: -1 }).select('createdAt').lean();
    const nowMs = Date.now();
    const latestMs = latestChangelog?.createdAt ? new Date(latestChangelog.createdAt).getTime() : 0;
    const viewedAt = new Date(Math.max(nowMs, latestMs));

    const user = await User.findByIdAndUpdate(
      userId,
      { lastViewedChangelogAt: viewedAt },
      { new: true }
    );
    res.json({ message: 'Changelog marked as viewed', lastViewedChangelogAt: user.lastViewedChangelogAt });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
}

async function sendVerificationOtp(req, res) {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(200).json({ success: false, message: 'User not found' });

    if (user.isEmailVerified) {
      return res.status(200).json({ success: false, message: 'Email is already verified' });
    }

    // Server-side rate limit: 60 seconds
    const now = new Date();
    if (user.emailVerificationOtpSentAt) {
      const timePassed = now.getTime() - new Date(user.emailVerificationOtpSentAt).getTime();
      if (timePassed < 60 * 1000) {
        const remainingSeconds = Math.ceil((60 * 1000 - timePassed) / 1000);
        return res.status(429).json({ 
          message: `Please wait ${remainingSeconds} seconds before requesting a new OTP.`,
          retryAfter: remainingSeconds
        });
      }
    }

    // Generate 6-digit numeric OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiry = new Date(now.getTime() + 15 * 60 * 1000); // 15 mins expiry

    user.emailVerificationOtp = otp;
    user.emailVerificationOtpExpiresAt = expiry;
    user.emailVerificationOtpSentAt = now;
    await user.save();

    // Send email
    try {
      await sendEmail({
        to: user.email,
        subject: 'Consistency Tracker - Email Verification Code',
        html: `
          <p>Hello ${user.name || 'there'},</p>
          <p>Please use the verification code below to verify your email address. This code is valid for 15 minutes.</p>
          <p style="font-size: 24px; font-weight: bold; font-family: monospace; letter-spacing: 2px; background: #f4f4f4; padding: 10px 20px; width: fit-content; border: 1px solid #ccc; margin: 18px 0;">${otp}</p>
          <p>If you did not request this verification, please ignore this email.</p>
        `
      });
      res.json({ success: true, message: 'Verification OTP sent successfully' });
    } catch (emailErr) {
      console.error('Email sending failed:', emailErr);
      res.status(500).json({ message: 'Failed to send verification email. Please try again.' });
    }
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
}

async function verifyEmail(req, res) {
  try {
    const { otp } = req.body;
    if (!otp) return res.status(200).json({ success: false, message: 'OTP is required' });

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(200).json({ success: false, message: 'User not found' });

    if (user.isEmailVerified) {
      return res.status(200).json({ success: false, message: 'Email is already verified' });
    }

    if (!user.emailVerificationOtp || user.emailVerificationOtp !== otp.trim()) {
      return res.status(200).json({ success: false, message: 'Invalid verification code' });
    }

    if (new Date() > new Date(user.emailVerificationOtpExpiresAt)) {
      return res.status(200).json({ success: false, message: 'Verification code has expired. Please request a new one.' });
    }

    user.isEmailVerified = true;
    user.emailVerificationOtp = null;
    user.emailVerificationOtpExpiresAt = null;
    user.emailVerificationOtpSentAt = null;
    await user.save();

    res.json({ success: true, message: 'Email verified successfully!' });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
}

const jwt = require('jsonwebtoken');

/**
 * POST /api/auth/refresh
 * Validates a refresh token and issues a new access token and rotated refresh token
 */
async function refresh(req, res) {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      return res.status(400).json({ message: 'Refresh token is required' });
    }

    const refreshSecret = process.env.JWT_REFRESH_SECRET || (process.env.JWT_SECRET + '_refresh');
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, refreshSecret);
    } catch (err) {
      return res.status(401).json({ message: 'Invalid or expired refresh token' });
    }

    if (decoded.type !== 'refresh') {
      return res.status(401).json({ message: 'Invalid token type' });
    }

    // Verify user exists and is active
    const user = await User.findById(decoded.userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }
    if (user.isBlacklisted) {
      return res.status(403).json({ message: 'User is blacklisted' });
    }

    // Generate new tokens
    const token = generateToken(user._id, user.email);
    const newRefreshToken = generateRefreshToken(user._id, user.email);

    res.json({
      token,
      refreshToken: newRefreshToken
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
}

module.exports = {
  register,
  login,
  oauthLogin,
  getAchievementPrivacy,
  setAchievementPrivacy,
  getProfileSettings,
  setProfileSettings,
  uploadProfilePicture,
  forgotPasswordOtp,
  validateOtp,
  resetPassword,
  deleteAccount,
  getFirebaseToken,
  getMediaUploadLimit,
  getChangelogList,
  markChangelogViewed,
  sendVerificationOtp,
  verifyEmail,
  refresh
};
