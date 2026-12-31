// Linking a listing that was published without an account, and everyone who
// must NOT be able to. Runs the real Worker against scripts/fake_supabase.mjs.
// No network. Run: node scripts/unit_listing_link.mjs
import worker from '../worker/index.js';
import { fakeSupabase } from './fake_supabase.mjs';

const ok = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) process.exitCode = 1; };
const db = fakeSupabase();
globalThis.fetch = db.handle;
const env = {
  PUBLIC_SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc-test',
  TURNSTILE_SKIP: '1', DESK_EMAIL: 'desk@example.com', RESEND_API_KEY: 're_test',
};

let ip = 0;
async function call(method, path, token, body, from) {
  const pending = [];
  const res = await worker.fetch(new Request(`https://startups.co.ke${path}`, {
    method,
    headers: {
      'content-type': 'application/json', 'cf-connecting-ip': from || `10.0.0.${++ip}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return { status: res.status, j: await res.json().catch(() => ({})) };
}
const publish = async (name, email, token) => (await call('POST', '/api/startup-create', token, {
  name, email, website: 'https://example.co.ke', tagline: 'A test listing', sector: 'SaaS', stage: 'Seed', county: 'Nairobi',
})).j.slug;
const mine = async (token) => (await call('GET', '/api/my-listings', token)).j;
const link = (slug, token, from) => call('POST', '/api/listing-link', token, { slug }, from);
const edit = (slug, token, extra = {}) => call('POST', '/api/listing-update', token, {
  slug, name: 'Edited', email: 'someone@else.co.ke', website: 'https://example.co.ke', tagline: 'Edited tagline', description: 'A fuller description', ...extra,
});

// ---- the founder who published without an account ----
const founder = db.user('founder@acme.co.ke');
const stranger = db.user('stranger@evil.com');
const acme = await publish('Acme', 'Founder@Acme.co.ke');
ok('published without an account: no owner', db.row(acme).data.userId === undefined);
ok('nobody can edit it before it is linked', (await edit(acme, founder)).status === 404);

let m = await mine(founder);
ok('the founder is offered it, not given it', m.linkable.length === 1 && m.linkable[0].slug === acme && m.count === 0);
ok('looking does not link', db.row(acme).data.userId === undefined);
ok('the offer never repeats the stored email', !JSON.stringify(m.linkable).toLowerCase().includes('founder@'));

// ---- someone else trying to take it ----
ok('a stranger is not offered it', (await mine(stranger)).linkable.length === 0);
const no = await link(acme, stranger);
ok('a stranger cannot link it', no.status === 404 && db.row(acme).data.userId === undefined);
const missing = await link('does-not-exist', stranger);
ok('refusals look the same as a missing listing', missing.status === 404 && missing.j.error === no.j.error);
ok('nobody signed in cannot link it', (await link(acme, null)).status === 401);
ok('an unconfirmed account with the right email cannot link it',
  (await link(acme, db.user('founder@acme.co.ke', { confirmed: false }))).status === 401);
for (const e of ['founder@acme.co.kee', 'xfounder@acme.co.ke', 'f%@acme.co.ke', '%', '*@acme.co.ke', 'founde_@acme.co.ke', 'founder@a\u212Ame.co.ke']) {
  const t = db.user(e);
  ok(`near-miss or wildcard address refused: ${e}`, (await link(acme, t)).status === 404 && (await mine(t)).linkable.length === 0);
}

// ---- "Confirm email" switched off: an address on an account proves nothing ----
db.state.autoconfirm = true;
ok('no offers while sign-ups are not checked', (await mine(founder)).linkable.length === 0);
ok('no linking while sign-ups are not checked', (await link(acme, founder)).status === 503 && !db.row(acme).data.userId);
db.state.autoconfirm = false;

// ---- linking and editing ----
db.state.mail.length = 0;
ok('the founder links it', (await link(acme, founder)).status === 200 && db.row(acme).data.userId === db.userId(founder));
ok('the desk is told', db.state.mail.length === 1 && db.state.mail[0].to[0] === 'desk@example.com' && /linked/.test(db.state.mail[0].subject));
ok('pressing twice is harmless', (await link(acme, founder)).status === 200 && db.state.mail.length === 1);
ok('the rest of the listing is untouched', db.row(acme).data.tagline === 'A test listing' && db.row(acme).data.source === 'anon' && db.row(acme).status === 'published');
m = await mine(founder);
ok('it is now under their listings', m.count === 1 && m.listings[0].slug === acme && m.linkable.length === 0);
ok('they can add a fuller description', (await edit(acme, founder)).status === 200 && db.row(acme).data.description === 'A fuller description');

// ---- a listing with an owner never changes hands ----
// The owner's edit above changed the contact email to someone@else.co.ke.
const newContact = db.user('someone@else.co.ke');
ok('the new contact email is not offered it', (await mine(newContact)).linkable.length === 0);
ok('the new contact email cannot take it', (await link(acme, newContact)).status === 404 && db.row(acme).data.userId === db.userId(founder));
const owned = await publish('Owned', 'stranger@evil.com', founder);
ok('an owned listing carrying your email is still not yours', (await link(owned, stranger)).status === 404 && db.row(owned).data.userId === db.userId(founder));

// ---- two people at the same moment, and changes in between ----
const raced = await publish('Raced', 'founder@acme.co.ke');
db.state.beforePatch = () => { db.row(raced).data.userId = 'someone-faster'; };
ok('losing a race does not overwrite the winner', (await link(raced, founder)).status === 404 && db.row(raced).data.userId === 'someone-faster');

// ---- hidden by the desk: linking must not bring it back ----
const hidden = await publish('Hidden', 'founder@acme.co.ke');
db.row(hidden).status = 'unlisted';
ok('a listing the desk hid cannot be linked', (await link(hidden, founder)).status === 404 && db.row(hidden).status === 'unlisted');

// ---- the desk chooses the email (wrong or missing address on the form) ----
const desk = db.user('desk@example.com');
const deskSet = (slug, email, token = desk) => call('POST', '/desk/data', token, { action: 'link-email', slug, email });
const typo = await publish('Typo', 'old@wrong.co.ke');
const oldAddress = db.user('old@wrong.co.ke');
ok('only the desk can choose the email', (await deskSet(typo, 'stranger@evil.com', stranger)).status === 404 && !db.row(typo).data.claimEmail);
ok('the desk needs a real address', (await deskSet(typo, 'nonsense')).status === 422);
ok('the desk sets it', (await deskSet(typo, 'Founder@acme.co.ke')).status === 200);
ok('the address typed on the form no longer counts', (await link(typo, oldAddress)).status === 404 && (await mine(oldAddress)).linkable.length === 0);
ok('the chosen address is offered it', (await mine(founder)).linkable.some((l) => l.slug === typo));
ok('the chosen address links it', (await link(typo, founder)).status === 200 && db.row(typo).data.userId === db.userId(founder));
ok('the desk cannot reassign an owned listing by accident', (await deskSet(typo, 'stranger@evil.com')).status === 409 && db.row(typo).data.claimEmail === 'founder@acme.co.ke');
const switched = await publish('Switched', 'founder@acme.co.ke');
db.state.beforePatch = () => { db.row(switched).data.claimEmail = 'other@acme.co.ke'; };
ok('a desk change made while linking wins', (await link(switched, founder)).status === 404 && !db.row(switched).data.userId);

// ---- brakes, and nothing private in public ----
let last;
for (let i = 0; i < 31; i++) last = await link('does-not-exist', stranger, '10.9.9.9');
ok('trying listing after listing hits the daily limit', last.status === 429);
const pub = await worker.fetch(new Request('https://startups.co.ke/startups/community/list.json'), env, {});
const page = await worker.fetch(new Request(`https://startups.co.ke/startups/community/${typo}`), env, {});
const text = (await pub.text()) + (await page.text());
ok('public pages show no email or owner', !/acme\.co\.ke|wrong\.co\.ke|user-\d|claimEmail|linkedEmail/.test(text));

console.log('listing link checks done');
