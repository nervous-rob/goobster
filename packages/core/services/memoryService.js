const db = require('../db');
const aiConfig = require('../config/aiConfig');
const kgConfig = require('../config/knowledgeGraphConfig');
const embeddingService = require('./embeddingService');
const { cosineSimilarity } = require('./embeddingService');

// Skip trivially short or command-like content; it pollutes recall.
const MIN_CONTENT_LENGTH = 20;
// Cap how many candidate rows are scored per recall (newest first).
// Only applies to the brute-force fallback path.
const MAX_CANDIDATES = 2000;

/**
 * Long-term semantic memory backed by SQLite.
 *
 * Messages are embedded asynchronously as conversations happen and recalled
 * via cosine similarity when a new message arrives, letting the bot remember
 * things far beyond the 20-message context window.
 *
 * Recall uses the sqlite-vec extension (indexed KNN inside SQLite, off the
 * JS hot path) when available, with vectors mirrored into per-dimension
 * virtual tables (memory_vec_<dims>, partitioned by guild+model). When the
 * extension can't load on a platform, recall falls back to the original
 * brute-force cosine scan over memory_embeddings.
 */
class MemoryService {
    constructor() {
        this._vecSynced = false;
    }

    isEnabled() {
        return aiConfig.memory.enabled;
    }

    /**
     * Whether indexed vector search is available on this platform.
     */
    isVecIndexAvailable() {
        try {
            return db.vecAvailable();
        } catch {
            return false;
        }
    }

    _vecTableName(dims) {
        return `memory_vec_${Number(dims)}`;
    }

    /** pgvector binds vectors as their text literal ('[1,2,3]'). */
    _pgVectorLiteral(vector) {
        return `[${Array.from(vector).join(',')}]`;
    }

    async _ensureVecTable(dims) {
        const d = Number(dims);
        if (!Number.isInteger(d) || d <= 0) throw new Error(`Invalid embedding dims: ${dims}`);
        const table = this._vecTableName(d);
        if (db.engine === 'postgres') {
            await db.run(
                `CREATE TABLE IF NOT EXISTS ${table} (
                    mem_id BIGINT PRIMARY KEY,
                    bucket TEXT NOT NULL,
                    embedding vector(${d}) NOT NULL
                )`
            );
            await db.run(`CREATE INDEX IF NOT EXISTS ${table}_hnsw ON ${table} USING hnsw (embedding vector_cosine_ops)`);
            await db.run(`CREATE INDEX IF NOT EXISTS ${table}_bucket ON ${table} (bucket)`);
            return;
        }
        await db.run(
            `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(
                mem_id INTEGER PRIMARY KEY,
                bucket TEXT partition key,
                embedding float[${d}] distance_metric=cosine
            )`
        );
    }

    async _existingVecTables() {
        if (db.engine === 'postgres') {
            return (await db.all(
                `SELECT table_name AS name FROM information_schema.tables
                 WHERE table_schema = current_schema() AND table_name LIKE 'memory_vec_%'`
            )).map(r => r.name).filter(name => /^memory_vec_\d+$/.test(name));
        }
        // vec0 creates shadow tables (memory_vec_N_info, _chunks, ...);
        // only the virtual tables themselves may be written to.
        return (await db.all(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'memory\\_vec\\_%' ESCAPE '\\'`
        )).map(r => r.name).filter(name => /^memory_vec_\d+$/.test(name));
    }

    /**
     * Bring the vec index in line with memory_embeddings: backfill missing
     * vectors (e.g. rows stored before the index existed or while the
     * extension was unavailable) and drop orphans left by direct deletes.
     * Runs once per process on first use; cheap when already in sync.
     */
    async syncVecIndex() {
        if (!this.isVecIndexAvailable()) return;

        for (const { dims } of await db.all('SELECT DISTINCT dims FROM memory_embeddings')) {
            const table = this._vecTableName(dims);
            await this._ensureVecTable(dims);
            if (db.engine === 'postgres') {
                // Stored embeddings are float32 BYTEA; SQL cannot cast that
                // to a pgvector, so backfill through JS in bounded batches.
                for (;;) {
                    const missing = await db.all(
                        `SELECT m.id, m.guildId, m.model, m.embedding
                         FROM memory_embeddings m
                         WHERE m.dims = @dims AND NOT EXISTS (
                             SELECT 1 FROM ${table} v WHERE v.mem_id = m.id)
                         LIMIT 500`,
                        { dims }
                    );
                    if (missing.length === 0) break;
                    for (const row of missing) {
                        const vector = new Float32Array(
                            row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
                        await db.run(
                            `INSERT INTO ${table} (mem_id, bucket, embedding)
                             VALUES (@memId, @bucket, @embedding) ON CONFLICT DO NOTHING`,
                            { memId: row.id, bucket: `${row.guildId}|${row.model}`, embedding: this._pgVectorLiteral(vector) }
                        );
                    }
                }
                continue;
            }
            await db.run(
                `INSERT INTO ${table} (mem_id, bucket, embedding)
                 SELECT m.id, m.guildId || '|' || m.model, m.embedding
                 FROM memory_embeddings m
                 WHERE m.dims = @dims AND m.id NOT IN (SELECT mem_id FROM ${table})`,
                { dims }
            );
        }
        await this.cleanupVecIndex();
    }

    /**
     * Remove vec-index entries whose source memory row is gone. Called after
     * bulk deletions (prune, retention, erasure) so derived vectors don't
     * outlive the memories they were computed from.
     */
    async cleanupVecIndex() {
        if (!this.isVecIndexAvailable()) return;
        for (const table of await this._existingVecTables()) {
            await db.run(`DELETE FROM ${table} WHERE mem_id NOT IN (SELECT id FROM memory_embeddings)`);
        }
    }

    async _vecIndexInsert(memId, guildId, model, vector) {
        if (!this.isVecIndexAvailable()) return;
        try {
            await this._ensureVecTable(vector.length);
            if (db.engine === 'postgres') {
                await db.run(
                    `INSERT INTO ${this._vecTableName(vector.length)} (mem_id, bucket, embedding)
                     VALUES (@memId, @bucket, @embedding) ON CONFLICT DO NOTHING`,
                    { memId, bucket: `${guildId}|${model}`, embedding: this._pgVectorLiteral(vector) }
                );
                return;
            }
            await db.run(
                `INSERT INTO ${this._vecTableName(vector.length)} (mem_id, bucket, embedding)
                 VALUES (@memId, @bucket, @embedding)`,
                {
                    // vec0 only accepts strict INTEGER bindings for its
                    // primary key; JS numbers bind as REAL, so use BigInt.
                    memId: BigInt(memId),
                    bucket: `${guildId}|${model}`,
                    embedding: Buffer.from(vector.buffer)
                }
            );
        } catch (error) {
            console.warn('[MemoryService] Failed to index memory vector:', error.message);
        }
    }

    /**
     * Store a memory. Fire-and-forget friendly: never throws.
     * @param {Object} entry - { guildId, channelId, authorId, authorName, content }
     * @returns {Promise<boolean>} whether the memory was stored
     */
    async remember({ guildId, channelId, authorId, authorName, content }) {
        if (!await require('./personalPolicyService').memoryAllowed(guildId, 'learnMemories')) return null;
        try {
            if (!this.isEnabled() || !guildId || !content) return false;
            if (channelId && await this.isChannelExcluded(guildId, channelId)) return false;

            const trimmed = content.trim();
            if (trimmed.length < MIN_CONTENT_LENGTH || trimmed.startsWith('/')) return false;

            // Skip if we stored identical content for this guild recently
            const duplicate = await db.get(
                `SELECT id FROM memory_embeddings
                 WHERE guildId = @guildId AND content = @content
                 ORDER BY id DESC LIMIT 1`,
                { guildId, content: trimmed }
            );
            if (duplicate) return false;

            const { vector, model } = await embeddingService.embed(trimmed);

            if (!await require('./personalPolicyService').memoryAllowed(guildId, 'learnMemories')) return false;
            const lastInsertRowid = await db.insert(
                `INSERT INTO memory_embeddings (guildId, channelId, authorId, authorName, content, embedding, dims, model)
                 VALUES (@guildId, @channelId, @authorId, @authorName, @content, @embedding, @dims, @model)`,
                {
                    guildId,
                    channelId: channelId || null,
                    authorId: authorId || null,
                    authorName: authorName || null,
                    content: trimmed,
                    embedding: Buffer.from(vector.buffer),
                    dims: vector.length,
                    model
                }
            );
            await this._vecIndexInsert(Number(lastInsertRowid), guildId, model, vector);

            await this._prune(guildId);
            // A stored memory is the one place every conversational surface
            // (Discord text, DMs, web chat, voice) converges, so it is where
            // the attention system learns that a person said something. The
            // event is a hint only - the sweep re-derives everything from
            // state - so a privacy-excluded channel silently opting out here
            // is exactly the behaviour we want.
            this._publishMessageEvent({ guildId, channelId, authorId, memoryId: Number(lastInsertRowid) });
            return true;
        } catch (error) {
            console.warn('[MemoryService] Failed to store memory:', error.message);
            return false;
        }
    }

    /** Announce a new message on the domain bus (never throws). */
    _publishMessageEvent({ guildId, channelId, authorId, memoryId }) {
        if (!authorId) return;
        try {
            const domainEventBus = require('./domainEventBus');
            domainEventBus.publish(domainEventBus.TOPICS.CONVERSATION_MESSAGE_CREATED, {
                userId: authorId, guildId, channelId: channelId || null, memoryId
            });
        } catch { /* the event bus must never break a memory write */ }
    }

    /**
     * Keep each guild's memory bounded by deleting the oldest entries, and
     * apply the guild's retention window when one is configured.
     */
    async _prune(guildId) {
        const max = aiConfig.memory.maxEntriesPerGuild;
        let pruned = 0;
        // SQLite treats a negative OFFSET as zero, which would erase all guild memories.
        if (Number.isSafeInteger(max) && max >= 0) {
            // Seek the first excess id in (guildId, id). At or below the cap
            // the subquery returns NULL, so there is no range to delete.
            pruned = (await db.run(
                `DELETE FROM memory_embeddings
                 WHERE guildId = @guildId AND id <= (
                     SELECT id FROM memory_embeddings
                     WHERE guildId = @guildId
                     ORDER BY id DESC LIMIT 1 OFFSET @max
                 )`,
                { guildId, max }
            )).changes;
        }
        const expired = await this.applyRetention(guildId);
        // Retention already cleans the entire vector index when it deletes rows.
        if (pruned > 0 && expired === 0) await this.cleanupVecIndex();
    }

    /**
     * Purge memories older than the guild's retention window (if set).
     * @returns {number} rows removed
     */
    async applyRetention(guildId) {
        const row = await db.get(
            'SELECT memory_retention_days FROM guild_settings WHERE guildId = @guildId',
            { guildId }
        );
        const days = row?.memory_retention_days;
        if (!days || days <= 0) return 0;

        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
        const stale = await db.all(
            'SELECT id FROM memory_embeddings WHERE guildId = @guildId AND createdAt < @cutoff',
            { guildId, cutoff }
        );
        return await this.deleteMemoriesByIds(stale.map(r => r.id));
    }

    /**
     * Apply retention for every guild that has a window configured. Runs from
     * the nightly consolidation pass so quiet guilds still get purged.
     * @returns {number} total rows removed
     */
    async applyRetentionAll() {
        const guilds = await db.all(
            `SELECT guildId FROM guild_settings
             WHERE memory_retention_days IS NOT NULL AND memory_retention_days > 0`
        );
        let removed = 0;
        for (const { guildId } of guilds) {
            removed += await this.applyRetention(guildId);
        }
        if (removed > 0) await this.cleanupVecIndex();
        return removed;
    }

    /**
     * Channels the bot must not remember (privacy scope control).
     */
    async isChannelExcluded(guildId, channelId) {
        return Boolean(await db.get(
            `SELECT 1 FROM memory_channel_exclusions
             WHERE guildId = @guildId AND channelId = @channelId`,
            { guildId, channelId }
        ));
    }

    async excludeChannel(guildId, channelId) {
        await db.run(
            `INSERT INTO memory_channel_exclusions (guildId, channelId)
             VALUES (@guildId, @channelId)
             ON CONFLICT(guildId, channelId) DO NOTHING`,
            { guildId, channelId }
        );
        // Drop anything already remembered from that channel
        const stale = await db.all(
            `SELECT id FROM memory_embeddings
             WHERE guildId = @guildId AND channelId = @channelId`,
            { guildId, channelId }
        );
        return await this.deleteMemoriesByIds(stale.map(r => r.id));
    }

    async includeChannel(guildId, channelId) {
        return (await db.run(
            `DELETE FROM memory_channel_exclusions
             WHERE guildId = @guildId AND channelId = @channelId`,
            { guildId, channelId }
        )).changes;
    }

    async getExcludedChannels(guildId) {
        return (await db.all(
            `SELECT channelId FROM memory_channel_exclusions
             WHERE guildId = @guildId ORDER BY createdAt ASC`,
            { guildId }
        )).map(r => r.channelId);
    }

    /**
     * Recall memories relevant to a query via cosine similarity.
     * Never throws; returns [] on any failure.
     *
     * @param {Object} params - { guildId, query, limit, minSimilarity, excludeContents, authorId }
     * @returns {Promise<Array<{content, authorName, createdAt, similarity}>>}
     */
    async recall({ guildId, query, limit, minSimilarity, excludeContents = [], authorId = null }) {
        if (!await require('./personalPolicyService').memoryAllowed(guildId, 'useMemories')) return [];
        try {
            if (!this.isEnabled() || !guildId || !query) return [];

            const k = limit ?? aiConfig.memory.recallLimit;
            const threshold = minSimilarity ?? aiConfig.memory.minSimilarity;

            const { vector: queryVector, model } = await embeddingService.embed(query);
            const excluded = new Set(excludeContents.map(c => String(c).trim()));
            const fetchK = k + 4;

            let results;
            if (this.isVecIndexAvailable()) {
                try {
                    results = await this._recallIndexed({
                        guildId, model, queryVector, k: fetchK, threshold, excluded, authorId
                    });
                } catch (error) {
                    console.warn('[MemoryService] Indexed recall failed, falling back to scan:', error.message);
                    results = await this._recallBruteForce({
                        guildId, model, queryVector, k: fetchK, threshold, excluded, authorId
                    });
                }
            } else {
                results = await this._recallBruteForce({
                    guildId, model, queryVector, k: fetchK, threshold, excluded, authorId
                });
            }

            return this._prioritizeUndistilled(results, k);
        } catch (error) {
            console.warn('[MemoryService] Recall failed:', error.message);
            return [];
        }
    }

    _prioritizeUndistilled(results, k) {
        if (!results?.length) return [];
        const undistilled = results.filter(r => !r.distilled);
        const distilled = results.filter(r => r.distilled);
        const picked = [...undistilled.slice(0, k)];
        if (picked.length < k) {
            picked.push(...distilled.slice(0, Math.min(2, k - picked.length)));
        }
        return picked.slice(0, k);
    }

    async markDistilled(memoryIds) {
        if (!Array.isArray(memoryIds) || memoryIds.length === 0) return 0;
        const placeholders = memoryIds.map((_, i) => `@m${i}`).join(', ');
        const params = {};
        memoryIds.forEach((id, i) => { params[`m${i}`] = id });
        return (await db.run(
            `UPDATE memory_embeddings SET distilledAt = CURRENT_TIMESTAMP
             WHERE id IN (${placeholders}) AND distilledAt IS NULL`,
            params
        )).changes;
    }

    async purgeDistilledMemories() {
        const days = kgConfig.DISTILLED_MEMORY_RETENTION_DAYS;
        if (!days || days <= 0) return 0;
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
            .toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
        const stale = await db.all(
            `SELECT id FROM memory_embeddings
             WHERE distilledAt IS NOT NULL AND distilledAt < @cutoff`,
            { cutoff }
        );
        return await this.deleteMemoriesByIds(stale.map(r => r.id));
    }

    /**
     * Delete memories by id and clean kg provenance + vec index.
     * @param {number[]} memoryIds
     * @returns {number} rows removed
     */
    async deleteMemoriesByIds(memoryIds) {
        if (!Array.isArray(memoryIds) || memoryIds.length === 0) return 0;
        const knowledgeGraphService = require('./knowledgeGraphService');
        await knowledgeGraphService.cleanupProvenanceForMemories(memoryIds);

        const placeholders = memoryIds.map((_, i) => `@m${i}`).join(', ');
        const params = {};
        memoryIds.forEach((id, i) => { params[`m${i}`] = id });

        const removed = (await db.run(
            `DELETE FROM memory_embeddings WHERE id IN (${placeholders})`,
            params
        )).changes;
        if (removed > 0) await this.cleanupVecIndex();
        return removed;
    }

    /**
     * KNN recall through the sqlite-vec index (partitioned by guild+model,
     * cosine distance computed inside SQLite).
     */
    async _recallIndexed({ guildId, model, queryVector, k, threshold, excluded, authorId = null }) {
        if (!this._vecSynced) {
            await this.syncVecIndex();
            this._vecSynced = true;
        }

        const table = this._vecTableName(queryVector.length);
        await this._ensureVecTable(queryVector.length);

        // Over-fetch to absorb entries filtered out below (context-window
        // exclusions and stale index rows deleted since the last cleanup).
        const fetchK = k + excluded.size + 8;

        const authorFilter = authorId ? ' AND m.authorId = @authorId' : '';
        const rowParams = {
            bucket: `${guildId}|${model}`,
            fetchK
        };
        if (authorId) rowParams.authorId = authorId;

        const rows = db.engine === 'postgres'
            ? await db.all(
                `SELECT m.content, m.authorName, m.channelId, m.createdAt, m.distilledAt, v.distance
                 FROM (
                     SELECT mem_id, (embedding <=> @queryVec) AS distance FROM ${table}
                     WHERE bucket = @bucket
                     ORDER BY embedding <=> @queryVec ASC
                     LIMIT @fetchK
                 ) v
                 JOIN memory_embeddings m ON m.id = v.mem_id
                 WHERE 1=1${authorFilter}
                 ORDER BY v.distance ASC`,
                { ...rowParams, queryVec: this._pgVectorLiteral(queryVector) }
            )
            : await db.all(
                `SELECT m.content, m.authorName, m.channelId, m.createdAt, m.distilledAt, v.distance
                 FROM (
                     SELECT mem_id, distance FROM ${table}
                     WHERE bucket = @bucket AND embedding MATCH @queryVec AND k = @fetchK
                 ) v
                 JOIN memory_embeddings m ON m.id = v.mem_id
                 WHERE 1=1${authorFilter}
                 ORDER BY v.distance ASC`,
                { ...rowParams, queryVec: Buffer.from(queryVector.buffer) }
            );

        const results = [];
        for (const row of rows) {
            const similarity = 1 - row.distance; // cosine distance -> similarity
            if (similarity < threshold) break;   // rows are sorted by distance
            if (excluded.has(row.content)) continue;
            results.push({
                content: row.content,
                authorName: row.authorName,
                channelId: row.channelId,
                createdAt: row.createdAt,
                similarity,
                distilled: Boolean(row.distilledAt)
            });
            if (results.length >= k) break;
        }
        return results;
    }

    /**
     * Original brute-force cosine scan (used when sqlite-vec is unavailable).
     */
    async _recallBruteForce({ guildId, model, queryVector, k, threshold, excluded, authorId = null }) {
        // Only compare vectors from the same embedding model
        let sql = `SELECT content, authorName, channelId, createdAt, distilledAt, embedding, dims
                   FROM memory_embeddings
                   WHERE guildId = @guildId AND model = @model`;
        const params = { guildId, model, max: MAX_CANDIDATES };
        if (authorId) {
            sql += ' AND authorId = @authorId';
            params.authorId = authorId;
        }
        sql += ' ORDER BY id DESC LIMIT @max';
        const rows = await db.all(sql, params);

        const scored = [];
        for (const row of rows) {
            if (row.dims !== queryVector.length) continue;
            if (excluded.has(row.content)) continue;

            const vector = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.dims);
            const similarity = cosineSimilarity(queryVector, vector);
            if (similarity >= threshold) {
                scored.push({
                    content: row.content,
                    authorName: row.authorName,
                    channelId: row.channelId,
                    createdAt: row.createdAt,
                    similarity,
                    distilled: Boolean(row.distilledAt)
                });
            }
        }

        scored.sort((a, b) => b.similarity - a.similarity);
        return scored.slice(0, k);
    }

    /**
     * Format recalled memories as a system-prompt block. Returns null when
     * there is nothing to inject.
     */
    formatForPrompt(memories) {
        if (!memories || memories.length === 0) return null;

        const lines = memories.map(m => {
            const when = m.createdAt ? m.createdAt.split(' ')[0] : 'unknown date';
            const who = m.authorName || 'someone';
            return `- [${when}] ${who}: ${m.content}`;
        });

        return `LONG-TERM MEMORY:
The following are relevant excerpts from past conversations here (retrieved by semantic similarity). Use them for context when helpful, but don't force references to them:
${lines.join('\n')}`;
    }

    /**
     * Memory stats for a guild.
     */
    async getStats(guildId) {
        const row = await db.get(
            `SELECT COUNT(*) AS count, MIN(createdAt) AS oldest, MAX(createdAt) AS newest
             FROM memory_embeddings WHERE guildId = @guildId`,
            { guildId }
        );
        return {
            count: row?.count || 0,
            oldest: row?.oldest || null,
            newest: row?.newest || null,
            backend: embeddingService.getBackend(),
            model: embeddingService.getModelId(),
            enabled: this.isEnabled()
        };
    }

    /**
     * Delete all memories for a guild. Returns number of rows removed.
     */
    async forgetGuild(guildId) {
        const stale = await db.all(
            'SELECT id FROM memory_embeddings WHERE guildId = @guildId',
            { guildId }
        );
        return await this.deleteMemoriesByIds(stale.map(r => r.id));
    }

    /**
     * Count memories authored by a user in a guild.
     */
    async countUserMemories(guildId, authorId) {
        const row = await db.get(
            `SELECT COUNT(*) AS count FROM memory_embeddings
             WHERE guildId = @guildId AND authorId = @authorId`,
            { guildId, authorId }
        );
        return row?.count || 0;
    }

    /**
     * Delete all memories authored by a user in a guild (per-user erasure).
     * @returns {number} rows removed
     */
    async forgetUser(guildId, authorId) {
        const stale = await db.all(
            `SELECT id FROM memory_embeddings
             WHERE guildId = @guildId AND authorId = @authorId`,
            { guildId, authorId }
        );
        return await this.deleteMemoriesByIds(stale.map(r => r.id));
    }
}

module.exports = new MemoryService();
