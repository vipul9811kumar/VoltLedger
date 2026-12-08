/**
 * POST /api/early-access
 * Public endpoint — no Clerk auth required.
 * Writes directly to the DB for instant response, then fires notification
 * emails via the API in the background (non-blocking).
 */
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@voltledger/db';

const SUBMISSION_LIMIT = 5;
const SUBMISSION_WINDOW_MS = 10 * 60 * 1000;
const submissionWindows = new Map<string, { count: number; resetAt: number }>();

function getSubmissionWindow(ip: string, now: number) {
  let window = submissionWindows.get(ip);
  if (!window || window.resetAt <= now) {
    window = { count: 0, resetAt: now + SUBMISSION_WINDOW_MS };
    submissionWindows.set(ip, window);
  }

  if (submissionWindows.size > 2000) {
    for (const [key, value] of submissionWindows) {
      if (value.resetAt <= now) submissionWindows.delete(key);
    }
    if (submissionWindows.size > 2000) {
      const oldestKey = submissionWindows.keys().next().value;
      if (oldestKey) submissionWindows.delete(oldestKey);
    }
  }

  return window;
}

// Allow cross-origin POST from the marketing site
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin':  '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { firstName, lastName, email, company, role, website, _gotcha } = body as Record<string, string>;

  // Honeypot: real users never see or fill this field, so any value means a bot.
  // Return success without writing to the DB or sending email.
  if (website || _gotcha) {
    return NextResponse.json(
      { id: 'skipped', message: "Request received. We'll be in touch within 48 hours." },
      { status: 201, headers: { 'Access-Control-Allow-Origin': '*' } }
    );
  }

  const ip =
    req.headers.get('x-real-ip')?.trim() ||
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown';
  const now = Date.now();
  const window = getSubmissionWindow(ip, now);
  if (window.count >= SUBMISSION_LIMIT) {
    return NextResponse.json(
      { error: 'Too many submissions. Please try again later.' },
      {
        status: 429,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Retry-After': String(Math.ceil((window.resetAt - now) / 1000)),
        },
      }
    );
  }
  window.count += 1;

  if (!firstName || !lastName || !email || !company || !role) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  // Write to DB immediately — no API cold-start wait
  const record = await prisma.earlyAccessRequest.upsert({
    where:  { email },
    update: { firstName, lastName, company, role, status: 'PENDING' },
    create: { firstName, lastName, email, company, role },
  });

  // Fire-and-forget: ask the API to send notification emails
  // If the API is cold or down, the record is already saved — nothing is lost
  const apiUrl = process.env.INTERNAL_API_URL;
  if (apiUrl) {
    fetch(`${apiUrl}/v1/early-access`, {
      method:  'POST',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify({ firstName, lastName, email, company, role }),
    }).catch(err => console.warn('[early-access] background email failed:', err));
  }

  return NextResponse.json(
    { id: record.id, message: "Request received. We'll be in touch within 48 hours." },
    {
      status: 201,
      headers: { 'Access-Control-Allow-Origin': '*' },
    }
  );
}
