export class UnfollowerScanner {
    constructor({ userId, csrfToken, fetchFollowingPage, fetchFollowersPage, verifyFollowedBy, getProfileStats, unfollowUser, onProgress, onResult, onComplete, onUnfollowProgress, config }) {
        this.userId = userId;
        this.csrfToken = csrfToken;
        this.fetchFollowingPage = fetchFollowingPage;
        this.fetchFollowersPage = fetchFollowersPage;
        this.verifyFollowedBy = verifyFollowedBy;
        this.getProfileStats = getProfileStats;
        this.unfollowUser = unfollowUser;
        this.skipped = [];
        this.following = [];
        this.followers = [];
        this.unfollowers = [];
        this.isPaused = false;
        this.isScanning = false;
        this.stopScan = false;

        this.onProgress = onProgress || (() => {});
        this.onResult = onResult || (() => {});
        this.onComplete = onComplete || (() => {});
        this.onUnfollowProgress = onUnfollowProgress || (() => {});

        // Varsayılan gecikmeler: tarayıcı konsolundaki komutlara yakın tutulmuştur
        // (daha önce per-kullanıcı doğrulama nedeniyle dakikalar sürüyordu).
        this.config = config || {
            timeBetweenRequests: 700,
            timeAfterFiveRequests: 3500,
            timeBetweenUnfollows: 2500,
            timeAfterFiveUnfollows: 60000
        };
    }


    async _sleep(ms) {
        let remaining = ms;
        while (remaining > 0) {
            const chunk = Math.min(remaining, 20000);
            await new Promise(resolve => setTimeout(resolve, chunk));
            remaining -= chunk;
            try {
                if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getPlatformInfo) {
                    await chrome.runtime.getPlatformInfo();
                }
            } catch (e) { /* yoksay */ }
        }
    }

    _getNaturalDelay(baseTime) {
        let u = 0, v = 0;
        while (u === 0) u = Math.random();
        while (v === 0) v = Math.random();
        const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
        let delay = baseTime + z * (baseTime * 0.15);
        delay = Math.max(baseTime * 0.6, Math.min(baseTime * 1.4, delay));
        return Math.floor(delay);
    }

    
    async _fetchPageList(fetchPage, typeLabel, expectedTotal = 0) {
        if (typeof fetchPage !== 'function') {
            throw new Error(`${typeLabel} listesi sağlayıcısı tanımlı değil.`);
        }

        let users = [];
        const seenIds = new Set();
        let hasNextPage = true;
        let maxId = null;
        let requestCount = 0;
        const maxRetries = 3;
        let total = expectedTotal > 0 ? expectedTotal : 0;

        while (hasNextPage && !this.stopScan) {
            if (this.isPaused) {
                await this._sleep(1000);
                continue;
            }

            let retryCount = 0;
            let success = false;
            let result = null;

            while (retryCount < maxRetries && !success && !this.stopScan) {
                try {
                    result = await fetchPage(maxId);

                    if (!result || !result.ok) {
                        const status = result ? result.status : null;
                        if (status === 429 || (status && status >= 500)) {
                            throw new Error(`HTTP ${status}`);
                        }
                        const message = result && (result.message || result.error)
                            ? (result.message || result.error)
                            : 'bilinmeyen hata';
                        throw new Error(String(message).slice(0, 200));
                    }

                    success = true;
                } catch (error) {
                    retryCount++;
                    if (retryCount >= maxRetries) {
                        this.onProgress({ type: 'error', message: `${typeLabel} tarama hatası: ${error.message}` });
                        hasNextPage = false;
                        break;
                    }
                    const backoff = Math.pow(2, retryCount) * 1000;
                    this.onProgress({
                        type: 'warning',
                        message: `${typeLabel} hız sınırı aşıldı, ${backoff / 1000} saniye bekleniyor...`
                    });
                    await this._sleep(backoff);
                }
            }

            if (!success || this.stopScan) break;

            const data = result.data || {};
            const pageUsers = Array.isArray(data.users) ? data.users : [];

            for (const item of pageUsers) {
                const rawId = item.pk || item.id || item.pk_id;
                if (!rawId) continue;
                const id = String(rawId);
                if (seenIds.has(id)) continue;
                seenIds.add(id);
                users.push({
                    id: id,
                    username: item.username,
                    full_name: item.full_name,
                    profile_pic_url: item.profile_pic_url,
                    is_verified: !!item.is_verified
                });
            }

            if (total <= 0) total = users.length;
            if (users.length > total) total = users.length;

            this.onProgress({
                type: typeLabel,
                scanned: users.length,
                total: total,
                percentage: total > 0 ? Math.min(100, Math.round((users.length / total) * 100)) : 0
            });

            const nextMaxId = data.next_max_id ? String(data.next_max_id) : null;
            const apiHasMore = data.has_more === true;

            if (!apiHasMore || !nextMaxId || nextMaxId === maxId) {
                hasNextPage = false;
            } else {
                maxId = nextMaxId;
            }

            requestCount++;
            const baseDelay = (requestCount % 5 === 0)
                ? this.config.timeAfterFiveRequests
                : this.config.timeBetweenRequests;

            if (hasNextPage && !this.stopScan) {
                await this._sleep(this._getNaturalDelay(baseDelay));
            }
        }
        return users;
    }

    
    async _getProfileStats(userId) {
        if (typeof this.getProfileStats !== 'function') return null;
        try {
            return await this.getProfileStats(userId);
        } catch (error) {
            this.onProgress({
                type: 'warning',
                message: `Profil istatistikleri alınamadı: ${error.message}`
            });
            return null;
        }
    }

    async scan() {
        if (this.isScanning) return;
        this.isScanning = true;
        this.isPaused = false;
        this.stopScan = false;
        this.skipped = [];
        this.following = [];
        this.followers = [];
        this.unfollowers = [];
        this.consecutiveFailures = 0;

        this.onProgress({ type: 'start' });

        try {
            
            const profileStats = await this._getProfileStats(this.userId);
            if (this.stopScan) return;

            const expectedFollowing = profileStats && typeof profileStats.following === 'number'
                ? profileStats.following
                : 0;
            const expectedFollowers = profileStats && typeof profileStats.followers === 'number'
                ? profileStats.followers
                : 0;

            
            this.following = await this._fetchPageList(this.fetchFollowingPage, 'following', expectedFollowing);
            if (this.stopScan) return;

            
            this.followers = await this._fetchPageList(this.fetchFollowersPage, 'followers', expectedFollowers);
            if (this.stopScan) return;

            
            const followerIds = new Set(this.followers.map(u => u.id));
            this.unfollowers = this.following.filter(u => !followerIds.has(u.id));

            
            this.onProgress({ type: 'verify_start' });
            this.onResult(this.unfollowers, false);
            this.onComplete({
                success: true,
                summary: {
                    followers: profileStats && profileStats.followers != null ? profileStats.followers : '—',
                    following: this.following.length,
                    unfollowers: this.unfollowers.length,
                    skipped: this.skipped.length
                }
            });
        } catch (error) {
            this.onProgress({ type: 'error', message: error.message });
        } finally {
            this.isScanning = false;
        }
    }

    pause() { this.isPaused = true; }
    resume() { this.isPaused = false; }
    stop() { this.stopScan = true; }

    async unfollow(usersToUnfollow) {
        if (typeof this.unfollowUser !== 'function') {
            this.onUnfollowProgress({ success: false, message: 'Takipten çıkarma sağlayıcısı tanımlı değil.' });
            return;
        }

        this.stopScan = false;

        for (let i = 0; i < usersToUnfollow.length; i++) {
            if (this.stopScan) break;
            const user = usersToUnfollow[i];
            let blocked = false;

            try {
                await this.unfollowUser(user.id);
                this.onUnfollowProgress({
                    success: true,
                    user: user,
                    progress: { current: i + 1, total: usersToUnfollow.length }
                });
            } catch (error) {
                blocked = !!error.blocked;
                this.onUnfollowProgress({
                    success: false,
                    user: user,
                    message: error.message,
                    blocked: blocked,
                    progress: { current: i + 1, total: usersToUnfollow.length }
                });
            }

            
            if (blocked) break;

            if (i + 1 < usersToUnfollow.length) {
                const baseDelay = ((i + 1) % 5 === 0)
                    ? this.config.timeAfterFiveUnfollows
                    : this.config.timeBetweenUnfollows;
                await this._sleep(this._getNaturalDelay(baseDelay));
            }
        }
    }
}
