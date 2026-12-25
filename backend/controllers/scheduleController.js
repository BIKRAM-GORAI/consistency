const Schedule = require('../models/Schedule');
const Day = require('../models/Day');
const User = require('../models/User');
const AdminMessageLog = require('../models/AdminMessageLog');

const FREE_SCHEDULE_LIMIT = 5;
const PREMIUM_SCHEDULE_LIMIT = 15;
const MAX_CATEGORIES_PER_SCHEDULE = 5;
const MAX_TASKS_PER_CATEGORY = 10;

function isUserPremium(user) {
  return Boolean(
    user &&
    user.subscriptionTier === 'premium' &&
    (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > new Date())
  );
}

/**
 * When a user is on the Free tier, delete their oldest schedules beyond
 * FREE_SCHEDULE_LIMIT so only the latest 5 remain.
 */
async function pruneExcessSchedulesIfFree(userId, isPremium, preloadedSchedulesDesc = null) {
  if (isPremium) return preloadedSchedulesDesc;
  const list = preloadedSchedulesDesc || await Schedule.find({ userId }).sort({ createdAt: -1 }).select('_id').lean();
  if (list.length <= FREE_SCHEDULE_LIMIT) return list;
  const excessIds = list.slice(FREE_SCHEDULE_LIMIT).map(s => s._id);
  await Schedule.deleteMany({ _id: { $in: excessIds }, userId });
  return list.slice(0, FREE_SCHEDULE_LIMIT);
}

function isValidDateStr(str) {
  return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);
}

function isWithin36HourWindow(dateStr) {
  if (!isValidDateStr(dateStr)) return false;
  const targetMs = new Date(`${dateStr}T00:00:00.000Z`).getTime();
  const nowMs = Date.now();
  const diffHours = Math.abs(nowMs - targetMs) / (1000 * 60 * 60);
  // Allow 36h past buffer + 24h ahead for UTC+14 timezones
  return diffHours <= 48;
}

function parseDateParts(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y, m - 1, d));
  return {
    year: y,
    month: m,
    dayOfMonth: d,
    weekday: utcDate.getUTCDay(), // 0..6
    utcMs: utcDate.getTime(),
  };
}

function doesScheduleMatchDate(schedule, dateStr) {
  if (!isValidDateStr(dateStr)) return false;
  if (schedule.startDate && dateStr < schedule.startDate) return false;

  const { weekday, dayOfMonth, utcMs } = parseDateParts(dateStr);

  switch (schedule.recurrenceType) {
    case 'daily':
      return true;
    case 'weekdays':
      return Array.isArray(schedule.weekdays) && schedule.weekdays.includes(weekday);
    case 'monthly_dates':
      return Array.isArray(schedule.monthlyDates) && schedule.monthlyDates.includes(dayOfMonth);
    default:
      return false;
  }
}

function sanitizeCategories(categories) {
  if (!Array.isArray(categories)) return [];
  return categories
    .map(c => ({
      name: String(c?.name || '').trim().slice(0, 80),
      tasks: (Array.isArray(c?.tasks) ? c.tasks : [])
        .map(t => ({ title: String(t?.title || t || '').trim().slice(0, 200) }))
        .filter(t => t.title.length > 0),
    }))
    .filter(c => c.name.length > 0 && c.tasks.length > 0);
}

function mergeScheduleIntoDay(dayDoc, schedule) {
  const sid = schedule._id;
  if (!Array.isArray(dayDoc.appliedScheduleIds)) dayDoc.appliedScheduleIds = [];
  if (dayDoc.appliedScheduleIds.some(id => String(id) === String(sid))) {
    return false;
  }

  for (const sCat of (schedule.categories || [])) {
    const existingCat = dayDoc.categories.find(
      c => c.name.trim().toLowerCase() === sCat.name.trim().toLowerCase()
    );
    if (existingCat) {
      if (!existingCat.scheduleId) existingCat.scheduleId = sid;
      const existingTitles = new Set(existingCat.tasks.map(t => t.title.trim().toLowerCase()));
      for (const sTask of (sCat.tasks || [])) {
        if (!existingTitles.has(sTask.title.trim().toLowerCase())) {
          existingCat.tasks.push({
            title: sTask.title,
            completed: false,
            scheduleId: sid,
          });
          existingTitles.add(sTask.title.trim().toLowerCase());
        }
      }
    } else {
      dayDoc.categories.push({
        name: sCat.name,
        scheduleId: sid,
        tasks: (sCat.tasks || []).map(t => ({
          title: t.title,
          completed: false,
          scheduleId: sid,
        })),
      });
    }
  }

  dayDoc.appliedScheduleIds.push(sid);
  return true;
}

// GET /api/schedules
const getSchedules = async (req, res) => {
  try {
    const userId = req.user.userId;
    const [user, schedules] = await Promise.all([
      User.findById(userId).select('subscriptionTier subscriptionExpiresAt').lean(),
      Schedule.find({ userId }).sort({ createdAt: -1 }).lean(),
    ]);
    const isPremium = isUserPremium(user);
    const limit = isPremium ? PREMIUM_SCHEDULE_LIMIT : FREE_SCHEDULE_LIMIT;
    const keptSchedules = await pruneExcessSchedulesIfFree(userId, isPremium, schedules);
    res.json({ schedules: keptSchedules, limit, isPremium, used: keptSchedules.length });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

// POST /api/schedules
const createSchedule = async (req, res) => {
  try {
    const userId = req.user.userId;
    const [user, existingCount] = await Promise.all([
      User.findById(userId).select('subscriptionTier subscriptionExpiresAt').lean(),
      Schedule.countDocuments({ userId }),
    ]);

    const isPremium = isUserPremium(user);
    const limit = isPremium ? PREMIUM_SCHEDULE_LIMIT : FREE_SCHEDULE_LIMIT;
    const effectiveCount = (!isPremium && existingCount > FREE_SCHEDULE_LIMIT)
      ? (await pruneExcessSchedulesIfFree(userId, false)).length
      : existingCount;

    if (effectiveCount >= limit) {
      return res.status(403).json({
        message: isPremium
          ? `Premium limit reached (${limit} schedules max).`
          : `Free tier allows up to ${limit} schedules. Upgrade to Premium for up to ${PREMIUM_SCHEDULE_LIMIT}.`,
      });
    }

    const name = String(req.body.name || '').trim().slice(0, 80);
    const recurrenceType = req.body.recurrenceType;
    const categories = sanitizeCategories(req.body.categories);
    const weekdays = Array.isArray(req.body.weekdays)
      ? [...new Set(req.body.weekdays.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))]
      : [];
    const monthlyDates = Array.isArray(req.body.monthlyDates)
      ? [...new Set(req.body.monthlyDates.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 31))]
      : [];
    const startDate = isValidDateStr(req.body.startDate)
      ? req.body.startDate
      : new Date().toISOString().slice(0, 10);

    if (!name) return res.status(400).json({ message: 'Schedule name is required.' });
    if (!categories.length) {
      return res.status(400).json({ message: 'Add at least one category with one task.' });
    }
    if (categories.length > MAX_CATEGORIES_PER_SCHEDULE) {
      return res.status(400).json({ message: `A schedule can have at most ${MAX_CATEGORIES_PER_SCHEDULE} categories.` });
    }
    if (categories.some(c => c.tasks.length > MAX_TASKS_PER_CATEGORY)) {
      return res.status(400).json({ message: `Each category can have at most ${MAX_TASKS_PER_CATEGORY} tasks.` });
    }
    if (!['daily', 'weekdays', 'monthly_dates'].includes(recurrenceType)) {
      return res.status(400).json({ message: 'Invalid recurrence type.' });
    }
    if (recurrenceType === 'weekdays' && !weekdays.length) {
      return res.status(400).json({ message: 'Select at least one weekday.' });
    }
    if (recurrenceType === 'monthly_dates' && !monthlyDates.length) {
      return res.status(400).json({ message: 'Select at least one date of the month.' });
    }

    const schedule = new Schedule({
      userId,
      name,
      categories,
      recurrenceType,
      weekdays,
      monthlyDates,
      startDate,
      status: 'active',
    });
    await schedule.save();

    // If today's date was passed and matches immediately, materialize it right away
    let materializedDay = null;
    const todayStr = req.body.todayStr;
    if (isWithin36HourWindow(todayStr) && doesScheduleMatchDate(schedule, todayStr)) {
      let dayDoc = await Day.findOne({ userId, date: todayStr });
      if (!dayDoc) {
        dayDoc = new Day({ userId, date: todayStr, categories: [], appliedScheduleIds: [] });
      }
      if (mergeScheduleIntoDay(dayDoc, schedule)) {
        await dayDoc.save();
        schedule.lastGeneratedDate = todayStr;
        schedule.lastGeneratedDayId = dayDoc._id;
        await schedule.save();
      }
      materializedDay = dayDoc;
    }

    res.status(201).json({ schedule, day: materializedDay });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

// PATCH /api/schedules/:id
const updateSchedule = async (req, res) => {
  try {
    const schedule = await Schedule.findOne({ _id: req.params.id, userId: req.user.userId });
    if (!schedule) return res.status(404).json({ message: 'Schedule not found.' });

    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim().slice(0, 80);
      if (!name) return res.status(400).json({ message: 'Schedule name is required.' });
      schedule.name = name;
    }
    if (req.body.categories !== undefined) {
      const categories = sanitizeCategories(req.body.categories);
      if (!categories.length) {
        return res.status(400).json({ message: 'Add at least one category with one task.' });
      }
      if (categories.length > MAX_CATEGORIES_PER_SCHEDULE) {
        return res.status(400).json({ message: `A schedule can have at most ${MAX_CATEGORIES_PER_SCHEDULE} categories.` });
      }
      if (categories.some(c => c.tasks.length > MAX_TASKS_PER_CATEGORY)) {
        return res.status(400).json({ message: `Each category can have at most ${MAX_TASKS_PER_CATEGORY} tasks.` });
      }
      schedule.categories = categories;
    }
    if (req.body.recurrenceType !== undefined) {
      if (!['daily', 'weekdays', 'monthly_dates'].includes(req.body.recurrenceType)) {
        return res.status(400).json({ message: 'Invalid recurrence type.' });
      }
      schedule.recurrenceType = req.body.recurrenceType;
    }
    if (req.body.weekdays !== undefined) {
      schedule.weekdays = [...new Set((req.body.weekdays || []).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))];
    }
    if (req.body.monthlyDates !== undefined) {
      schedule.monthlyDates = [...new Set((req.body.monthlyDates || []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 31))];
    }

    await schedule.save();

    let rerunDay = null;
    let rerunApplied = false;
    if (req.body.rerun === true && isWithin36HourWindow(req.body.todayStr)) {
      const todayStr = req.body.todayStr;
      let dayDoc = await Day.findOne({ userId: req.user.userId, date: todayStr });

      if (dayDoc) {
        const sidStr = String(schedule._id);
        dayDoc.categories = (dayDoc.categories || [])
          .map(cat => {
            cat.tasks = (cat.tasks || []).filter(t => String(t.scheduleId || '') !== sidStr);
            if (String(cat.scheduleId || '') === sidStr) cat.scheduleId = null;
            return cat;
          })
          .filter(cat => cat.tasks.length > 0);
        dayDoc.appliedScheduleIds = (dayDoc.appliedScheduleIds || []).filter(id => String(id) !== sidStr);
      }

      schedule.status = 'active';
      schedule.consecutiveMisses = 0;
      schedule.lastEvaluatedMissDate = '';

      if (doesScheduleMatchDate(schedule, todayStr)) {
        if (!dayDoc) {
          dayDoc = new Day({ userId: req.user.userId, date: todayStr, categories: [], appliedScheduleIds: [] });
        }
        if (mergeScheduleIntoDay(dayDoc, schedule)) {
          await dayDoc.save();
          schedule.lastGeneratedDate = todayStr;
          schedule.lastGeneratedDayId = dayDoc._id;
          rerunApplied = true;
        }
      } else if (dayDoc) {
        await dayDoc.save();
        if (schedule.lastGeneratedDate === todayStr) {
          schedule.lastGeneratedDate = '';
          schedule.lastGeneratedDayId = null;
        }
      }

      await schedule.save();
      rerunDay = dayDoc;
    }

    res.json({ schedule, day: rerunDay, rerunApplied });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

// DELETE /api/schedules/:id
const deleteSchedule = async (req, res) => {
  try {
    const deleted = await Schedule.findOneAndDelete({ _id: req.params.id, userId: req.user.userId });
    if (!deleted) return res.status(404).json({ message: 'Schedule not found.' });
    res.json({ message: 'Schedule deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

// POST /api/schedules/:id/restart
const restartSchedule = async (req, res) => {
  try {
    const userId = req.user.userId;
    const schedule = await Schedule.findOne({ _id: req.params.id, userId });
    if (!schedule) return res.status(404).json({ message: 'Schedule not found.' });

    schedule.status = 'active';
    schedule.consecutiveMisses = 0;
    schedule.lastEvaluatedMissDate = '';

    let materializedDay = null;
    const todayStr = req.body?.todayStr;
    if (isWithin36HourWindow(todayStr) && doesScheduleMatchDate(schedule, todayStr)) {
      let dayDoc = await Day.findOne({ userId, date: todayStr });
      if (!dayDoc) {
        dayDoc = new Day({ userId, date: todayStr, categories: [], appliedScheduleIds: [] });
      }
      if (mergeScheduleIntoDay(dayDoc, schedule)) {
        await dayDoc.save();
        schedule.lastGeneratedDate = todayStr;
        schedule.lastGeneratedDayId = dayDoc._id;
      }
      materializedDay = dayDoc;
    }

    await schedule.save();
    res.json({ schedule, day: materializedDay, materializedToday: Boolean(materializedDay) });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

// POST /api/schedules/:id/pause
const pauseSchedule = async (req, res) => {
  try {
    const schedule = await Schedule.findOne({ _id: req.params.id, userId: req.user.userId });
    if (!schedule) return res.status(404).json({ message: 'Schedule not found.' });
    schedule.status = 'paused_manual';
    await schedule.save();

    let rerunDay = null;
    let rerunApplied = false;
    if (req.body.rerun === true && isWithin36HourWindow(req.body.todayStr)) {
      const todayStr = req.body.todayStr;
      let dayDoc = await Day.findOne({ userId: req.user.userId, date: todayStr });

      if (dayDoc) {
        const sidStr = String(schedule._id);
        dayDoc.categories = (dayDoc.categories || [])
          .map(cat => {
            cat.tasks = (cat.tasks || []).filter(t => String(t.scheduleId || '') !== sidStr);
            if (String(cat.scheduleId || '') === sidStr) cat.scheduleId = null;
            return cat;
          })
          .filter(cat => cat.tasks.length > 0);
        dayDoc.appliedScheduleIds = (dayDoc.appliedScheduleIds || []).filter(id => String(id) !== sidStr);
      }

      schedule.status = 'active';
      schedule.consecutiveMisses = 0;
      schedule.lastEvaluatedMissDate = '';

      if (doesScheduleMatchDate(schedule, todayStr)) {
        if (!dayDoc) {
          dayDoc = new Day({ userId: req.user.userId, date: todayStr, categories: [], appliedScheduleIds: [] });
        }
        if (mergeScheduleIntoDay(dayDoc, schedule)) {
          await dayDoc.save();
          schedule.lastGeneratedDate = todayStr;
          schedule.lastGeneratedDayId = dayDoc._id;
          rerunApplied = true;
        }
      } else if (dayDoc) {
        await dayDoc.save();
        if (schedule.lastGeneratedDate === todayStr) {
          schedule.lastGeneratedDate = '';
          schedule.lastGeneratedDayId = null;
        }
      }

      await schedule.save();
      rerunDay = dayDoc;
    }

    res.json({ schedule, day: rerunDay, rerunApplied });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

// POST /api/schedules/sync-today
// Client-triggered on app open: checks per-schedule 2-miss rule and merges today's matching schedules into ONE Day card.
const syncTodaySchedules = async (req, res) => {
  try {
    const userId = req.user.userId;
    const todayStr = req.body?.todayStr;
    if (!isWithin36HourWindow(todayStr)) {
      return res.status(400).json({ message: 'Invalid or out-of-window todayStr.' });
    }

    const user = await User.findById(userId).select('subscriptionTier subscriptionExpiresAt').lean();
    if (!isUserPremium(user)) {
      await pruneExcessSchedulesIfFree(userId, false);
    }

    const activeSchedules = await Schedule.find({ userId, status: 'active' });
    if (!activeSchedules.length) {
      return res.json({ day: null, newlyPaused: [], materializedCount: 0 });
    }

    // Batch-fetch any previous generated days needed for miss evaluation
    const prevDayIds = activeSchedules
      .filter(s => s.lastGeneratedDate && s.lastGeneratedDate < todayStr && s.lastEvaluatedMissDate !== s.lastGeneratedDate && s.lastGeneratedDayId)
      .map(s => s.lastGeneratedDayId);

    const prevDays = prevDayIds.length
      ? await Day.find({ _id: { $in: prevDayIds }, userId }).select('categories').lean()
      : [];
    const prevDayMap = new Map(prevDays.map(d => [String(d._id), d]));

    const newlyPaused = [];
    const toMaterialize = [];

    for (const s of activeSchedules) {
      let dirty = false;

      // 1. Evaluate previous scheduled run for this individual schedule (2-miss rule)
      if (s.lastGeneratedDate && s.lastGeneratedDate < todayStr && s.lastEvaluatedMissDate !== s.lastGeneratedDate) {
        const prevDay = s.lastGeneratedDayId ? prevDayMap.get(String(s.lastGeneratedDayId)) : null;
        let completedAnyFromSchedule = false;
        if (prevDay && Array.isArray(prevDay.categories)) {
          for (const cat of prevDay.categories) {
            for (const t of (cat.tasks || [])) {
              if (t.completed && String(t.scheduleId || cat.scheduleId || '') === String(s._id)) {
                completedAnyFromSchedule = true;
                break;
              }
            }
            if (completedAnyFromSchedule) break;
          }
        }

        if (completedAnyFromSchedule) {
          s.consecutiveMisses = 0;
        } else {
          s.consecutiveMisses = (s.consecutiveMisses || 0) + 1;
        }
        s.lastEvaluatedMissDate = s.lastGeneratedDate;
        dirty = true;

        if (s.consecutiveMisses >= 2) {
          s.status = 'paused_inactive';
          newlyPaused.push({ _id: s._id, name: s.name });
          await s.save();
          continue;
        }
      }

      // 2. Check if today matches this schedule's recurrence
      if (doesScheduleMatchDate(s, todayStr) && s.lastGeneratedDate !== todayStr) {
        toMaterialize.push(s);
      } else if (dirty) {
        await s.save();
      }
    }

    let dayDoc = null;
    let materializedCount = 0;

    if (toMaterialize.length > 0) {
      dayDoc = await Day.findOne({ userId, date: todayStr });
      if (!dayDoc) {
        dayDoc = new Day({ userId, date: todayStr, categories: [], appliedScheduleIds: [] });
      }

      let dayModified = dayDoc.isNew;
      for (const s of toMaterialize) {
        const merged = mergeScheduleIntoDay(dayDoc, s);
        if (merged) {
          dayModified = true;
          materializedCount += 1;
        }
        s.lastGeneratedDate = todayStr;
        s.lastGeneratedDayId = dayDoc._id;
      }

      if (dayModified) {
        await dayDoc.save();
      }
      await Promise.all(toMaterialize.map(s => {
        s.lastGeneratedDayId = dayDoc._id;
        return s.save();
      }));
    }

    if (newlyPaused.length > 0) {
      try {
        const user = await User.findById(userId).select('email name').lean();
        const names = newlyPaused.map(s => s.name).join(', ');
        const safeNames = names.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const bodyText = `Your schedule${newlyPaused.length > 1 ? 's' : ''} (${names}) ${newlyPaused.length > 1 ? 'were' : 'was'} paused after 2 missed runs with no completed tasks. Open Day Schedules and click Restart anytime to resume.`;
        const bodyHtml = `<p style="margin:0;line-height:1.6;">Your schedule${newlyPaused.length > 1 ? 's' : ''} (<strong>${safeNames}</strong>) ${newlyPaused.length > 1 ? 'were' : 'was'} paused after <strong>2 missed runs</strong> with no completed scheduled tasks.<br><br>Open <strong>Day Schedules</strong> and click <strong>Restart</strong> anytime to resume.</p>`;
        await AdminMessageLog.create({
          batchId: `sched_pause_${userId}_${Date.now()}`,
          type: 'personal',
          recipientId: userId,
          recipientEmail: user?.email || 'user@consistency.local',
          recipientName: user?.name || '',
          subject: `Schedule Paused: ${names}`,
          bodyHtml,
          bodyText,
          mode: 'html',
          deliveryStatus: 'sent',
          readInApp: false,
        });
      } catch (notifErr) {
        console.warn('[syncTodaySchedules in-app notification error]', notifErr.message);
      }
    }

    res.json({ day: dayDoc, newlyPaused, materializedCount });
  } catch (err) {
    console.error('[syncTodaySchedules] Error:', err);
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

module.exports = {
  getSchedules,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  restartSchedule,
  pauseSchedule,
  syncTodaySchedules,
};
