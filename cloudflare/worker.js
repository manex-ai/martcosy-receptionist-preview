const ORIGIN = 'https://manex-ai.github.io';
const MODEL = 'models/gemini-3.1-flash-live-preview';
const HOURLY_LIMIT_PER_IP = 15;
const DAILY_LIMIT = 20;
const fields = ['name', 'phone', 'project', 'location', 'timing'];
const headers = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
  'Vary': 'Origin'
};
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

export class VoiceBudget {
  constructor(ctx) { this.storage = ctx.storage; }
  async fetch(req) {
    const data = await req.json();
    if (new URL(req.url).pathname === '/check') {
      const expires = await this.storage.get('ticket:' + data.ticket);
      return Response.json({ allowed: Number(expires) > Date.now() });
    }
    const stamp = new Date().toISOString();
    const day = stamp.slice(0, 10), hour = stamp.slice(0, 13);
    const ticket = crypto.randomUUID();
    const allowed = await this.storage.transaction(async tx => {
      const savedDay = await tx.get('day');
      const used = savedDay === day ? (await tx.get('total')) || 0 : 0;
      const key = 'ip:' + data.ip;
      const prior = await tx.get(key);
      const starts = prior?.hour === hour ? prior.n : 0;
      if (used >= DAILY_LIMIT || starts >= HOURLY_LIMIT_PER_IP) return false;
      if (savedDay !== day) {
        for (const k of (await tx.list({prefix:'ip:'})).keys()) await tx.delete(k);
        for (const [k, expiry] of await tx.list({prefix:'ticket:'})) {
          if (expiry <= Date.now()) await tx.delete(k);
        }
      }
      await tx.put('day', day);
      await tx.put('total', used + 1);
      await tx.put(key, {hour, n: starts + 1});
      await tx.put('ticket:' + ticket, Date.now() + 30 * 60 * 1000);
      return true;
    });
    return Response.json({allowed, ticket: allowed ? ticket : null});
  }
}

async function budgetRequest(env, route, data) {
  const budget = env.BUDGET.get(env.BUDGET.idFromName('global'));
  const res = await budget.fetch('https://budget/' + route, {
    method:'POST', body:JSON.stringify(data)
  });
  if (!res.ok) throw Error('Budget unavailable');
  return res.json();
}

async function emailCallback(data, env) {
  if (!env.RESEND_API_KEY || !env.CALLBACK_EMAIL) return json({error:'Email setup incomplete.'},503);
  if (data.confirmed !== true || !/^[a-f0-9-]{36}$/.test(data.ticket || '')) {
    return json({error:'A confirmed session is required.'},400);
  }
  const record = data.record;
  if (!fields.every(k => typeof record?.[k] === 'string' && record[k].trim() && record[k].length <= 800)
      || !/^\d{7,15}$/.test(record.phone.replace(/\D/g,''))) {
    return json({error:'Check the callback details.'},400);
  }
  const {allowed} = await budgetRequest(env,'check',{ticket:data.ticket});
  if (!allowed) return json({error:'Callback session expired.'},403);
  const text = fields.map(k => k + ': ' + record[k]).join('\n');
  const result = await fetch('https://api.resend.com/emails', {
    method:'POST',
    headers:{Authorization:'Bearer ' + env.RESEND_API_KEY, 'Content-Type':'application/json',
      'Idempotency-Key':'martcosy-callback/' + data.ticket},
    body:JSON.stringify({from:'onboarding@resend.dev',to:[env.CALLBACK_EMAIL],
      subject:'Martcosy test callback',text:'Fictional website test\n\n' + text})
  });
  if (!result.ok) return json({error:'Email submission could not be confirmed.'},502);
  if (!(await result.json()).id) return json({error:'Missing email receipt.'},502);
  return json({accepted:true});
}

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === '/health' && req.method === 'GET') {
      return json({service:'manex-voice',configured:Boolean(env.GEMINI_API_KEY),
        callbackConfigured:Boolean(env.RESEND_API_KEY && env.CALLBACK_EMAIL),demo:true,revision:4});
    }
    if (req.headers.get('Origin') !== ORIGIN) return json({error:'Origin not allowed'},403);
    if (req.method === 'OPTIONS') return new Response(null,{status:204,headers});
    if (!['/session','/callback'].includes(path) || req.method !== 'POST') return json({error:'Not found'},404);
    const data = await req.json().catch(() => null);
    if (data?.client !== 'martcosy') return json({error:'Unknown receptionist'},400);
    try {
      if (path === '/callback') return await emailCallback(data,env);
      if (!env.GEMINI_API_KEY) return json({error:'Receptionist setup is not complete.'},503);
      const ip = req.headers.get('CF-Connecting-IP');
      if (!ip) return json({error:'Request unavailable'},403);
      const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(ip));
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
      const reservation = await budgetRequest(env,'reserve',{ip:hash});
      if (!reservation.allowed) return json({error:'Demo call limit reached. Try again later.'},429);
      const now = Date.now();
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens',{
        method:'POST',headers:{'x-goog-api-key':env.GEMINI_API_KEY,'Content-Type':'application/json'},
        body:JSON.stringify({uses:1,expireTime:new Date(now+300000).toISOString(),
          newSessionExpireTime:new Date(now+60000).toISOString(),
          bidiGenerateContentSetup:{model:MODEL,generationConfig:{responseModalities:['AUDIO']}},
          fieldMask:'model,generation_config.response_modalities'})
      });
      if (!res.ok) {
        const details = await res.json().catch(() => null);
        const code = details?.error?.status;
        return json({error:'Voice provider unavailable. Check configured key, model access and quota.',
          providerStatus:res.status,providerCode:typeof code==='string' && /^[A-Z_]{1,50}$/.test(code)?code:'UNKNOWN'},502);
      }
      const token = await res.json();
      if (typeof token.name !== 'string' || !token.name.startsWith('auth_tokens/')) return json({error:'Invalid session response'},502);
      return json({token:token.name,model:MODEL,expiresIn:300,callbackTicket:reservation.ticket});
    } catch {
      return json({error:path === '/callback'?'Email submission could not be confirmed.':'Could not start voice session'},502);
    }
  }
};
