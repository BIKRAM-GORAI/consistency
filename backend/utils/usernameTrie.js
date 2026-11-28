/**
 * Dual In-Memory Prefix Tree (Trie) for instant O(L) username & name autocomplete.
 * Maintains separate tries for `username` and `name`, deduplicating results by user ID.
 * Warm-cached on serverless instances with a 5-minute TTL.
 */
class TrieNode {
  constructor() {
    this.children = Object.create(null);
    this.users = [];
  }
}

class UsernameTrie {
  constructor(ttlMs = 5 * 60 * 1000) {
    this.usernameRoot = new TrieNode();
    this.nameRoot = new TrieNode();
    this.ttlMs = ttlMs;
    this.lastLoadedAt = 0;
    this.loadingPromise = null;
  }

  isFresh() {
    return this.lastLoadedAt > 0 && (Date.now() - this.lastLoadedAt) < this.ttlMs;
  }

  invalidate() {
    this.lastLoadedAt = 0;
  }

  _insertInto(root, key, userObj) {
    if (!key) return;
    let node = root;
    for (let i = 0; i < key.length; i++) {
      const ch = key[i];
      if (!node.children[ch]) {
        node.children[ch] = new TrieNode();
      }
      node = node.children[ch];
    }
    node.users.push(userObj);
  }

  insert(usernameKey, userObj, nameKey = '') {
    if (usernameKey) {
      this._insertInto(this.usernameRoot, usernameKey, userObj);
    }
    if (nameKey) {
      this._insertInto(this.nameRoot, nameKey, userObj);
    }
  }

  async ensureLoaded(UserModel) {
    if (this.isFresh()) return;
    if (this.loadingPromise) {
      await this.loadingPromise;
      return;
    }

    this.loadingPromise = (async () => {
      try {
        const users = await UserModel.find({
          username: { $exists: true, $ne: null },
          isBlacklisted: { $ne: true }
        })
          .select('username name profilePicture currentStreak highestStreak subscriptionTier subscriptionExpiresAt')
          .lean();

        this.usernameRoot = new TrieNode();
        this.nameRoot = new TrieNode();

        const now = Date.now();
        for (const u of users) {
          if (!u.username) continue;
          const isPremium = u.subscriptionTier === 'premium' &&
            (!u.subscriptionExpiresAt || new Date(u.subscriptionExpiresAt).getTime() > now);
          const userObj = {
            _id: u._id,
            username: u.username,
            name: u.name || u.username,
            profilePicture: u.profilePicture || '',
            currentStreak: u.currentStreak || 0,
            highestStreak: u.highestStreak || 0,
            isPremium
          };
          this.insert(
            u.username.toLowerCase(),
            userObj,
            u.name ? u.name.toLowerCase().trim() : ''
          );
        }

        this.lastLoadedAt = Date.now();
      } catch (err) {
        console.error('[UsernameTrie] Failed to load users:', err.message);
      } finally {
        this.loadingPromise = null;
      }
    })();

    await this.loadingPromise;
  }

  _collectFromRoot(root, q, limit, seenIds, results) {
    let node = root;
    for (let i = 0; i < q.length; i++) {
      const ch = q[i];
      if (!node.children[ch]) {
        return;
      }
      node = node.children[ch];
    }

    const stack = [node];
    while (stack.length > 0 && results.length < limit) {
      const curr = stack.pop();
      for (let i = 0; i < curr.users.length; i++) {
        const u = curr.users[i];
        const idKey = u._id ? String(u._id) : u.username;
        if (!seenIds.has(idKey)) {
          seenIds.add(idKey);
          results.push(u);
          if (results.length >= limit) return;
        }
      }
      const keys = Object.keys(curr.children);
      for (let i = keys.length - 1; i >= 0; i--) {
        stack.push(curr.children[keys[i]]);
      }
    }
  }

  searchPrefix(prefix, limit = 10) {
    const q = String(prefix || '').toLowerCase().trim();
    if (!q) return [];

    const results = [];
    const seenIds = new Set();

    // 1. Prioritize exact username prefix matches
    this._collectFromRoot(this.usernameRoot, q, limit, seenIds, results);

    // 2. Fill remaining slots with name prefix matches
    if (results.length < limit) {
      this._collectFromRoot(this.nameRoot, q, limit, seenIds, results);
    }

    return results;
  }
}

module.exports = new UsernameTrie();
