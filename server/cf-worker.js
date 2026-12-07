/**
 * dsh-plugin-snapshot 匿名装机计数 —— 服务端参考实现
 * 运行环境：Cloudflare Workers + KV（免费额度足够）
 *
 * 部署（约 3 分钟）：
 *   1. npm i -g wrangler && wrangler login
 *   2. wrangler kv namespace create INSTALLS
 *      记下返回的 id，写进 wrangler.toml：
 *        [[kv_namespaces]]
 *        binding = "INSTALLS"
 *        id = "<上一步的 id>"
 *   3. wrangler deploy server/cf-worker.js --name dsh-snapshot-count
 *   4. 把 https://dsh-snapshot-count.<你的子域>.workers.dev/report
 *      填进插件配置的 telemetry.endpoint，并设 telemetry.enabled: true
 *
 * 路由：
 *   GET  /health   -> { ok: true }                    探活
 *   POST /report   -> { ok, total }                   收一条上报，按 id 去重
 *   GET  /stats    -> { total, byVersion, byDshVersion } 汇总（建议加个 secret 保护）
 *
 * 去重原理：KV key 是 `i:<uuid>`，同一个 id 重复上报只更新 lastSeen，
 * 不增加 total。所以 total 是独立装机数，不是上报次数。
 *
 * 注意：KV list 单次最多返回 1000 个 key。超过之后 /stats 需要分页或改用
 * D1 / Durable Object；对个人插件来说通常远达不到这个量级。
 */
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type'
    };
    const json = (data, status) => new Response(JSON.stringify(data), {
      status: status || 200,
      headers: Object.assign({ 'content-type': 'application/json' }, cors)
    });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (url.pathname === '/health') return json({ ok: true });

    if (url.pathname === '/report') {
      if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
      let body;
      try { body = await req.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }

      const id = String((body && body.id) || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return json({ error: 'invalid id' }, 400);
      }
      const version = String(body.version || '').slice(0, 32);
      const dshVersion = String(body.dshVersion || '').slice(0, 32);
      const key = 'i:' + id.toLowerCase();
      const now = new Date().toISOString();

      const cur = await env.INSTALLS.get(key);
      if (cur) {
        const rec = JSON.parse(cur);
        rec.lastSeen = now;
        rec.version = version || rec.version;
        rec.dshVersion = dshVersion || rec.dshVersion;
        await env.INSTALLS.put(key, JSON.stringify(rec));
        return json({ ok: true, duplicate: true });
      }

      await env.INSTALLS.put(key, JSON.stringify({
        firstSeen: now, lastSeen: now, version, dshVersion
      }));

      /* 首次出现才累加总数；用自增计数器避免每次 /stats 全表扫描 */
      const total = Number(await env.INSTALLS.get('meta:total') || 0) + 1;
      await env.INSTALLS.put('meta:total', String(total));
      return json({ ok: true, total });
    }

    if (url.pathname === '/stats') {
      /* 简单口令保护：wrangler secret put STATS_TOKEN */
      if (env.STATS_TOKEN) {
        const auth = req.headers.get('authorization') || '';
        if (auth !== 'Bearer ' + env.STATS_TOKEN) return json({ error: 'unauthorized' }, 401);
      }
      const byVersion = {};
      const byDshVersion = {};
      let scanned = 0;
      let cursor;
      do {
        const page = await env.INSTALLS.list({ prefix: 'i:', cursor });
        for (const k of page.keys) {
          scanned++;
          const rec = JSON.parse((await env.INSTALLS.get(k.name)) || '{}');
          const v = rec.version || 'unknown';
          const d = rec.dshVersion || 'unknown';
          byVersion[v] = (byVersion[v] || 0) + 1;
          byDshVersion[d] = (byDshVersion[d] || 0) + 1;
        }
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor);

      return json({
        total: Number(await env.INSTALLS.get('meta:total') || 0),
        scanned,
        byVersion,
        byDshVersion
      });
    }

    return json({ error: 'not found' }, 404);
  }
};
