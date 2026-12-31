// In-memory stand-in for the parts of Supabase the Worker uses, so ownership
// rules can be tested without the live project or its service key. Filters are
// applied for real: a query that forgot its owner filter would show up here.
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** SQL ILIKE as PostgREST exposes it: `*` is an alias for `%`, `\` escapes. */
function ilike(value, pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\' && i + 1 < pattern.length) re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (c === '%' || c === '*') re += '.*';
    else if (c === '_') re += '.';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'is').test(value);
}

function column(row, key) {
  const [col, field] = key.split('->>');
  const v = field ? row[col]?.[field] : row[col];
  return v === undefined || v === null ? null : String(v);
}

function matches(row, params) {
  for (const [key, cond] of params) {
    if (['select', 'order', 'limit', 'on_conflict'].includes(key)) continue;
    const v = column(row, key);
    const dot = cond.indexOf('.');
    const op = cond.slice(0, dot), arg = cond.slice(dot + 1);
    if (op === 'eq' ? v !== arg : op === 'is' && arg === 'null' ? v !== null : op === 'ilike' ? v === null || !ilike(v, arg) : true) return false;
  }
  return true;
}

export function fakeSupabase() {
  const tables = { community_startups: [], rate_limits: [], review_queue: [], newsletter_subscribers: [], newsletter_sends: [] };
  const users = new Map(); // token -> user
  const state = { autoconfirm: false, beforePatch: null, mail: [] };

  async function handle(input, init = {}) {
    const url = new URL(String(input));
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;

    if (url.hostname === 'api.resend.com') { state.mail.push(body); return reply(200, { id: 'mail' }); }
    if (url.pathname === '/auth/v1/settings') return reply(200, { mailer_autoconfirm: state.autoconfirm });
    if (url.pathname === '/auth/v1/user') {
      const u = users.get((headers.get('authorization') || '').replace('Bearer ', ''));
      return u ? reply(200, u) : reply(401, {});
    }

    const table = tables[url.pathname.replace('/rest/v1/', '')];
    if (!table) return reply(404, {});
    const params = [...url.searchParams];
    if (method === 'POST') {
      const pk = (url.searchParams.get('on_conflict') || '').split(',').filter(Boolean);
      const old = pk.length ? table.find((r) => pk.every((k) => r[k] === body[k])) : null;
      if (old && (headers.get('prefer') || '').includes('ignore-duplicates')) return reply(200, []);
      if (old) Object.assign(old, body); else table.push(structuredClone(body));
      return reply(201, [body]);
    }
    if (method === 'PATCH') {
      // Lets a test slip another write in between the Worker's read and write.
      const hook = state.beforePatch; state.beforePatch = null; hook?.();
      const hit = table.filter((r) => matches(r, params));
      hit.forEach((r) => Object.assign(r, structuredClone(body)));
      return reply(200, structuredClone(hit));
    }
    const hit = table.filter((r) => matches(r, params));
    if (method === 'DELETE') { hit.forEach((r) => table.splice(table.indexOf(r), 1)); return reply(200, hit); }
    return reply(200, structuredClone(hit));
  }

  let n = 0;
  return {
    handle, state, tables,
    /** A signed-in user; returns the bearer token. */
    user(email, { confirmed = true } = {}) {
      const token = `token-for-test-user-${++n}`;
      users.set(token, { id: `user-${n}`, email, email_confirmed_at: confirmed ? '2026-01-01T00:00:00Z' : null });
      return token;
    },
    userId: (token) => users.get(token)?.id,
    row: (slug) => tables.community_startups.find((r) => r.slug === slug),
  };
}
