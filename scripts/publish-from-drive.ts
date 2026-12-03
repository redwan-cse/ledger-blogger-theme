import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import { submitUrlsToSearchEngines } from './lib/search-engine-indexer.js';
import { syncPostToGitHubBacklinkRepos } from './lib/github-research-syncer.js';
import { resolveCompanionLinks, type CatalogPost } from './lib/companion-link-resolver.js';
import { syncArchivePage } from './lib/archive-page-syncer.js';

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
}

const BLOG_ID = process.env.BLOGGER_BLOG_ID?.trim() || '5972841034338492159';
const CLIENT_ID = process.env.BLOGGER_CLIENT_ID?.trim() || process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
const CLIENT_SECRET = process.env.BLOGGER_CLIENT_SECRET?.trim() || process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
const REFRESH_TOKEN = process.env.BLOGGER_REFRESH_TOKEN?.trim();
const SERVICE_ACCOUNT_JSON = process.env.DRIVE_SERVICE_ACCOUNT_KEY?.trim();

const ROOT_FOLDER_ID = process.env.DRIVE_ROOT_FOLDER_ID?.trim() || '1bJGScEpKr2iuP6nynxAW_lNScI_8I0jq';
const QUEUE_FOLDER_ID = process.env.DRIVE_QUEUE_FOLDER_ID?.trim() || '1qR-RZ6MA1YJmLSAFYJQ-h7bAo-cf0QLY'; // Blog_Queue_Shared (2nd Account)
const PUBLISHED_FOLDER_NAME = 'Blog_Published';
const DEFAULT_PUBLISHED_FOLDER_ID = '1eyxxZCJF97Krkg49osWF_dc39x1SFmDX'; // Blog_Published (2nd Account)
const SPREADSHEET_ID = process.env.DRIVE_SHEET_ID?.trim() || '19XFToal3vWSZpNSW1hKksxq1uT4N-6r2FnIXeZrTkxQ'; // Content_Planner_and_History (2nd Account)

// 1. Authenticate with Google Drive & Sheets via Service Account JWT
async function getDriveAccessToken(sa: any): Promise<string> {
  const privateKeyRaw = sa.private_key || sa.privateKey;
  if (!privateKeyRaw) {
    throw new Error(`Service account private_key not found. Available JSON keys: ${Object.keys(sa).join(', ')}`);
  }

  const clientEmail = sa.client_email || sa.clientEmail;
  if (!clientEmail) {
    throw new Error(`Service account client_email not found. Available JSON keys: ${Object.keys(sa).join(', ')}`);
  }

  const normalizedKey = privateKeyRaw.includes('\\n') ? privateKeyRaw.replace(/\\n/g, '\n') : privateKeyRaw;

  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };

  const base64Url = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const encodedHeader = base64Url(header);
  const encodedClaim = base64Url(claim);
  const signatureInput = `${encodedHeader}.${encodedClaim}`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signatureInput);
  const signature = signer.sign(normalizedKey, 'base64url');
  const jwt = `${signatureInput}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });

  const data = await res.json() as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`Google Service Account Token Error: ${data.error || res.statusText} - ${data.error_description || ''}`);
  }

  return data.access_token;
}

async function syncAndCleanGoogleSheet(token: string, newRow?: (string | number)[]): Promise<void> {
  try {
    const getUrl = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/A1:Z100`;
    const getRes = await fetch(getUrl, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!getRes.ok) {
      console.warn(`[!] Failed to read Google Sheet: ${await getRes.text()}`);
      return;
    }
    const data = await getRes.json() as { values?: string[][] };
    let rows = data.values || [];

    if (rows.length === 0) {
      const header = ['Date', 'Day', 'Category', 'Post Title', 'Target / CVE', 'Components', 'Status', 'Live URL'];
      rows = newRow ? [header, newRow.map(String)] : [header];
    } else {
      const header = rows[0] || ['Date', 'Day', 'Category', 'Post Title', 'Target / CVE', 'Components', 'Status', 'Live URL'];
      const dataRows = rows.slice(1);

      // Deduplicate rows based on title or slug
      const uniqueMap = new Map<string, string[]>();
      let foundDuplicates = false;

      for (const row of dataRows) {
        // Normalize URL to clean canonical format (strip _0123... number suffix)
        if (row[7] && /_\d+\.html$/i.test(row[7])) {
          row[7] = row[7].replace(/_\d+\.html$/i, '.html');
          foundDuplicates = true;
        }

        const title = (row[3] || '').trim().toLowerCase();
        const url = (row[7] || '').trim();
        const slug = url.split('/').pop()?.replace(/_\d+\.html$/, '').replace(/\.html$/, '') || title;
        const key = slug || title;
        if (!key) continue;

        if (!uniqueMap.has(key)) {
          uniqueMap.set(key, row);
        } else {
          foundDuplicates = true;
          // If existing row has a URL with numbers and current row has clean URL, prefer clean URL
          const existingRow = uniqueMap.get(key)!;
          const existingUrl = existingRow[7] || '';
          if (/_\d+\.html$/i.test(existingUrl) && !/_\d+\.html$/i.test(url)) {
            uniqueMap.set(key, row);
          }
        }
      }

      // If newRow is provided, upsert it
      if (newRow) {
        const newTitle = String(newRow[3] || '').trim().toLowerCase();
        const newUrl = String(newRow[7] || '').trim();
        const newSlug = newUrl.split('/').pop()?.replace(/_\d+\.html$/, '').replace(/\.html$/, '') || newTitle;
        const key = newSlug || newTitle;
        uniqueMap.set(key, newRow.map(String));
      }

      const cleanedDataRows = Array.from(uniqueMap.values());
      rows = [header, ...cleanedDataRows];

      console.log(`\n--- Current Clean Google Sheet Entries (${cleanedDataRows.length}) ---`);
      cleanedDataRows.forEach((r, idx) => console.log(`  Entry ${idx + 1}: ${r[0]} | ${r[2]} | "${r[3]}" | ${r[7]}`));
      console.log(`--- End Google Sheet Entries ---\n`);

      if (!foundDuplicates && !newRow) {
        console.log(`[✓] Google Sheet is already clean (${cleanedDataRows.length} entries). No duplicates found.`);
        return;
      }
    }

    // Clear existing sheet range
    await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/A1:Z100:clear`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });

    // Write back cleaned rows
    const updateUrl = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/A1?valueInputOption=USER_ENTERED`;
    const updateRes = await fetch(updateUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ values: rows })
    });

    if (updateRes.ok) {
      console.log(`[✓] Successfully synced and deduplicated Content_Planner_and_History Google Sheet (${rows.length - 1} entries).`);
    } else {
      console.warn(`[!] Warning: Failed to update Google Sheet: ${await updateRes.text()}`);
    }
  } catch (e: any) {
    console.warn(`[!] Exception updating Google Sheet: ${e.message}`);
  }
}

// 1.1 Load catalog of published posts from Google Sheet and Blogger API
async function getCatalogFromSheetAndBlogger(
  driveToken: string,
  bloggerToken: string
): Promise<CatalogPost[]> {
  const map = new Map<string, string>(); // lowercase title -> canonical url

  // 1. Fetch from Google Sheets
  try {
    const getUrl = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/A1:Z200`;
    const res = await fetch(getUrl, {
      headers: { Authorization: `Bearer ${driveToken}` }
    });
    if (res.ok) {
      const data = (await res.json()) as { values?: string[][] };
      const rows = data.values || [];
      for (const row of rows.slice(1)) {
        const title = (row[3] || '').trim();
        const url = (row[7] || '').trim();
        if (title && url && url.startsWith('http')) {
          map.set(title.toLowerCase(), url);
        }
      }
    }
  } catch (e: any) {
    console.warn(`[Catalog] Notice reading Google Sheet: ${e.message}`);
  }

  // 2. Fetch from Blogger API
  try {
    const listRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts?maxResults=50&status=live`, {
      headers: { Authorization: `Bearer ${bloggerToken}` }
    });
    if (listRes.ok) {
      const listData = (await listRes.json()) as { items?: Array<{ id: string; url: string; title: string }> };
      for (const p of listData.items || []) {
        if (p.title && p.url) {
          map.set(p.title.trim().toLowerCase(), p.url);
        }
      }
    }
  } catch (e: any) {
    console.warn(`[Catalog] Notice reading Blogger API: ${e.message}`);
  }

  const catalog: CatalogPost[] = [];
  for (const [title, url] of map.entries()) {
    catalog.push({ title, url });
  }
  return catalog;
}

// 1.2 Automatically heals placeholder companion links (https://blogs.redwan.work/ or /search?q=) in live posts
async function healLiveCompanionLinks(
  bloggerToken: string,
  catalog: CatalogPost[]
): Promise<void> {
  if (catalog.length === 0) return;
  try {
    const listRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts?maxResults=20&status=live`, {
      headers: { Authorization: `Bearer ${bloggerToken}` }
    });
    if (!listRes.ok) return;

    const listData = (await listRes.json()) as {
      items?: Array<{ id: string; url: string; title: string; content?: string; labels?: string[]; customMetaData?: string }>;
    };

    for (const p of listData.items || []) {
      if (!p.content) continue;
      if (
        p.content.includes('href="https://blogs.redwan.work/"') ||
        p.content.includes("href='https://blogs.redwan.work/'") ||
        p.content.includes('href="https://blogs.redwan.work"') ||
        p.content.includes("href='https://blogs.redwan.work'") ||
        p.content.includes('href="/search?q=') ||
        p.content.includes("href='/search?q=") ||
        p.content.includes('Blue Team Defense') ||
        p.content.includes('Exploitation Mechanics')
      ) {
        const { resolvedContent, replacementsCount } = resolveCompanionLinks(p.content, catalog, p.title);
        if (replacementsCount > 0 && resolvedContent !== p.content) {
          console.log(`🩺 Auto-healing ${replacementsCount} companion link(s) in live post: "${p.title}"...`);
          const putRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts/${p.id}`, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${bloggerToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              kind: 'blogger#post',
              id: p.id,
              title: p.title,
              content: resolvedContent,
              labels: p.labels || [],
              ...(p.customMetaData ? { customMetaData: p.customMetaData } : {})
            })
          });
          if (putRes.ok) {
            console.log(`✅ Successfully healed companion links for: "${p.title}"`);
          } else {
            console.warn(`⚠️ Failed to heal post "${p.title}": ${await putRes.text()}`);
          }
        }
      }
    }
  } catch (err: any) {
    console.warn(`[Link Healer] Notice during companion link scan: ${err.message}`);
  }
}

// 2. Authenticate with Blogger as Md Redwan Ahmed via User Refresh Token
async function getBloggerAccessToken(): Promise<string> {
  if (process.env.BLOGGER_ACCESS_TOKEN?.trim()) {
    return process.env.BLOGGER_ACCESS_TOKEN.trim();
  }

  if (!CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN) {
    throw new Error('Missing Blogger OAuth credentials: CLIENT_ID, CLIENT_SECRET, and REFRESH_TOKEN are required.');
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
      grant_type: 'refresh_token'
    })
  });

  const data = await res.json() as { access_token?: string; scope?: string; error?: string; error_description?: string };
  if (!data.access_token) {
    throw new Error(`Failed to refresh Blogger access token: ${data.error} - ${data.error_description}`);
  }

  console.log(`User OAuth Token Scopes: ${data.scope || 'none'}`);

  return data.access_token;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const HTML_ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#039;': "'",
  '&#x27;': "'",
  '&#x2F;': '/',
  '&#32;': ' ',
  '&nbsp;': ' ',
};

export function decodeHtmlEntities(str: string): string {
  if (!str) return '';
  return str.replace(/&(?:amp|lt|gt|quot|#39|#039|#x27|#x2F|#32|nbsp);/g, (match) => HTML_ENTITY_MAP[match] ?? match);
}

/**
 * Determines the first Mermaid diagram type declared in the code after skipping frontmatter and comments.
 * Performs a linear line-by-line scan with O(N) complexity to avoid regular expression backtracking (ReDoS).
 */
export function getFirstDiagramHeader(code: string): string | null {
  if (!code) return null;
  const lines = code.split('\n');
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === '---') {
      inFrontmatter = !inFrontmatter;
      continue;
    }
    if (inFrontmatter) continue;
    if (trimmed.startsWith('%%')) continue;

    const match = trimmed.match(/^([A-Za-z0-9_-]+)/);
    if (match && match[1]) {
      const token = match[1].toLowerCase();
      if (
        token === 'flowchart' ||
        token === 'graph' ||
        token === 'sequencediagram' ||
        token.startsWith('classdiagram') ||
        token.startsWith('statediagram') ||
        token === 'erdiagram' ||
        token === 'journey' ||
        token === 'gantt' ||
        token === 'pie' ||
        token === 'quadrantchart' ||
        token === 'requirementdiagram' ||
        token === 'gitgraph' ||
        token.startsWith('c4') ||
        token === 'mindmap' ||
        token === 'timeline' ||
        token === 'zenuml' ||
        token.startsWith('sankey') ||
        token.startsWith('xychart') ||
        token.startsWith('block') ||
        token.startsWith('packet') ||
        token === 'kanban' ||
        token.startsWith('architecture')
      ) {
        return token;
      }
    }
    return null;
  }
  return null;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/\[.*?\]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

export interface SeoTitleValidationResult {
  length: number;
  status: 'ok' | 'advisory' | 'too_long';
  targetMax: number;
  warnThreshold: number;
  message?: string;
}

export function validateSeoTitleLength(title: string): SeoTitleValidationResult {
  const trimmed = title.trim();
  const length = trimmed.length;
  const targetMax = 60;
  const warnThreshold = 65;

  if (length > warnThreshold) {
    return {
      length,
      status: 'too_long',
      targetMax,
      warnThreshold,
      message: `SEO title length warning: "${trimmed}" is ${length} chars (exceeds ${warnThreshold}-char threshold; target <= ${targetMax} chars to avoid SERP truncation and Blogger slug collisions).`
    };
  }
  if (length > targetMax) {
    return {
      length,
      status: 'advisory',
      targetMax,
      warnThreshold,
      message: `SEO title advisory: "${trimmed}" is ${length} chars (slightly above ${targetMax}-char target).`
    };
  }
  return { length, status: 'ok', targetMax, warnThreshold };
}

export const CANONICAL_LABEL_MAP: Readonly<Record<string, string>> = {
  'ai security': 'AI Security',
  'ai security & ai engineering': 'AI Security',
  'ai security and ai engineering': 'AI Security',
  'ai & llm security': 'AI Security',
  'cloud & infra security': 'Cloud & Infrastructure Security',
  'cloud & infrastructure security': 'Cloud & Infrastructure Security',
  'cloud and infrastructure security': 'Cloud & Infrastructure Security',
  'cloud security': 'Cloud & Infrastructure Security',
  'dfir & architecture': 'DFIR & Architecture',
  'dfir, architecture & technical case studies': 'DFIR & Architecture',
  'dfir & technical case studies': 'DFIR & Architecture',
  'digital forensics': 'DFIR & Architecture',
  'devsecops': 'DevSecOps',
  'software engineering & devsecops': 'DevSecOps',
  'offensive security & identity': 'Offensive Security & Identity',
  'offensive security and identity': 'Offensive Security & Identity',
  'systems & platform engineering': 'Systems & Platform Engineering',
  'systems and platform engineering': 'Systems & Platform Engineering',
  'threat research & osint': 'Threat Research & OSINT',
  'threat research and osint': 'Threat Research & OSINT'
};

export function normalizeCanonicalLabel(rawLabel: string): string {
  const cleaned = rawLabel.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Cybersecurity';
  const mapped = CANONICAL_LABEL_MAP[cleaned.toLowerCase()];
  return mapped ?? cleaned;
}

/**
 * Mirrors Blogger's ~35-39 char word-bounded auto-slug truncation behavior so we can
 * detect same-month permalink prefix collisions before Blogger appends _0123456789.html.
 */
export function computeBloggerSlugPrefix(slug: string, maxLen = 38): string {
  const normalized = slug.toLowerCase().replace(/_\d+$/, '').replace(/^-+|-+$/g, '');
  if (normalized.length <= maxLen) return normalized;
  const slice = normalized.slice(0, maxLen);
  const lastHyphen = slice.lastIndexOf('-');
  return (lastHyphen >= 20 ? slice.slice(0, lastHyphen) : slice).replace(/-+$/g, '');
}

export interface SlugCollisionResult {
  hasCollision: boolean;
  candidatePrefix: string;
  targetYearMonth: string;
  collidingPosts: Array<{ title: string; url: string; existingPrefix: string }>;
}

export function detectSlugPrefixCollision(
  title: string,
  catalog: CatalogPost[],
  targetYearMonth?: string,
  existingPostUrl?: string
): SlugCollisionResult {
  const ym = targetYearMonth || `${new Date().getUTCFullYear()}/${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
  const candidateSlug = slugify(title);
  const candidatePrefix = computeBloggerSlugPrefix(candidateSlug, 38);
  const candidateShortPrefix = candidateSlug.slice(0, 35);
  const normalizedExistingUrl = existingPostUrl ? existingPostUrl.trim().toLowerCase() : '';
  const collidingPosts: Array<{ title: string; url: string; existingPrefix: string }> = [];

  if (!candidatePrefix) {
    return { hasCollision: false, candidatePrefix, targetYearMonth: ym, collidingPosts };
  }

  for (const entry of catalog) {
    if (!entry.url) continue;
    if (normalizedExistingUrl && entry.url.trim().toLowerCase() === normalizedExistingUrl) {
      continue;
    }
    const urlMatch = entry.url.match(/\/(\d{4}\/\d{2})\/([^/?#]+)\.html$/i);
    if (!urlMatch) continue;
    const entryYm = urlMatch[1]!;
    if (entryYm !== ym) continue;

    const urlBaseSlug = (urlMatch[2] ?? '').toLowerCase().replace(/_\d+$/, '');
    const urlPrefix = computeBloggerSlugPrefix(urlBaseSlug, 38);
    const titleSlug = slugify(entry.title || '');
    const titlePrefix = computeBloggerSlugPrefix(titleSlug, 38);

    const sameBoundedPrefix =
      urlPrefix === candidatePrefix ||
      (titlePrefix.length >= 20 && titlePrefix === candidatePrefix);
    const sameLeadingWindow =
      candidateShortPrefix.length >= 30 &&
      (urlBaseSlug.startsWith(candidateShortPrefix) ||
        candidateSlug.startsWith(urlBaseSlug.slice(0, 35)) && urlBaseSlug.length >= 30);

    if (sameBoundedPrefix || sameLeadingWindow) {
      collidingPosts.push({
        title: entry.title,
        url: entry.url,
        existingPrefix: urlPrefix
      });
    }
  }

  return {
    hasCollision: collidingPosts.length > 0,
    candidatePrefix,
    targetYearMonth: ym,
    collidingPosts
  };
}

export function extractSearchDescription(markdown: string, fallbackTitle?: string): string {
  if (!markdown && !fallbackTitle) return '';
  // Strip frontmatter if present
  let clean = (markdown || '').replace(/^---[\s\S]*?---\s*/, '');
  // Strip code blocks
  clean = clean.replace(/```[\s\S]*?```/g, '');
  // Strip inline code
  clean = clean.replace(/`([^`]+)`/g, '$1');
  // Strip image tags: ![alt](url)
  clean = clean.replace(/!\[.*?\]\(.*?\)/g, '');
  // Strip link markup but keep text: [text](url)
  clean = clean.replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1');
  // Strip bold and italics: **text**, *text*, __text__, _text_
  clean = clean.replace(/(\*\*|__)(.*?)\1/g, '$2');
  clean = clean.replace(/(\*|_)(.*?)\1/g, '$2');
  // Strip strikethrough: ~~text~~
  clean = clean.replace(/~~(.*?)~~/g, '$1');
  // Strip markdown headings: # Heading
  clean = clean.replace(/^#{1,6}\s+.*$/gm, '');
  // Strip GitHub alert callout markers and blockquote prefixes
  clean = clean.replace(/^\s*>\s*\[!(?:WARNING|IMPORTANT|NOTE|CAUTION|TIP)\]\s*/gim, '');
  clean = clean.replace(/^\s*>\s*/gm, '');
  // Strip markdown table delimiter rows and pipe characters
  clean = clean.replace(/^\s*\|[\s:\-|]+\|\s*$/gm, '');
  clean = clean.replace(/\|/g, ' ');
  // Strip HTML tags completely using iterative loop until convergence
  let prevClean = '';
  do {
    prevClean = clean;
    clean = clean.replace(/<[^>]+>/g, '');
  } while (clean !== prevClean);
  // Also strip any residual angle brackets
  clean = clean.replace(/[<>]/g, '');
  // Normalize whitespace
  clean = clean.replace(/\s+/g, ' ').trim();

  if (clean.length < 60 && fallbackTitle) {
    const cleanFallbackTitle = fallbackTitle.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
    clean = clean
      ? `${cleanFallbackTitle} — ${clean}`
      : `${cleanFallbackTitle} — Technical analysis, vulnerability research, and security engineering guide.`;
  }

  if (clean.length <= 155) return clean;
  // Truncate at word boundary so final string (including ellipsis) stays <= 155 chars
  const truncated = clean.slice(0, 152);
  const lastSpace = truncated.lastIndexOf(' ');
  return (lastSpace > 100 ? truncated.slice(0, lastSpace) : truncated).trim() + '...';
}

/**
 * Heals ASCII protocol ladder / handshake diagrams (e.g. |--->, |<---, bare bracket labels, lone pipes)
 * into a valid, standard Mermaid sequenceDiagram with actors, numbered steps, messages, and notes.
 * Supports multi-participant ladders, Unicode box-drawing rails (│, ├──, ┼, ►, ◄), and ASCII rails.
 */
export function healAsciiHandshakeDiagram(rawCode: string): string {
  if (!rawCode || !rawCode.trim()) return rawCode;

  // Never touch diagrams that have subgraphs, box borders, flowchart edge labels, or class/state/er diagrams
  if (/^\s*subgraph\b/im.test(rawCode) || /\bsubgraph\s+["\w]/i.test(rawCode)) {
    return rawCode;
  }
  if (/^\s*(?:classDiagram|stateDiagram|erDiagram|gitGraph|pie)\b/im.test(rawCode)) {
    return rawCode;
  }
  if (/^\s*\+[-=+]+\+\s*$/m.test(rawCode)) {
    return rawCode; // Handled by healAsciiBoxDiagram
  }
  if (/-->\|[^|\r\n]+\||<--\|[^|\r\n]+\||<-->\|[^|\r\n]+\|/.test(rawCode)) {
    return rawCode;
  }

  // Check for Unicode ladder lines or ASCII ladder arrows
  const hasUnicodeLadder =
    /[│|]\s*[-=─]+[>►]|[│|]\s*[<◄][-=─]+|[<◄][-=─]+[│|]|[-=─]+[>►][│|]|├──.+[►>]|[◄<]──.+[┤│]|[│|]\s*──\s*\d+\./m.test(rawCode);
  const hasAsciiLadder =
    /(?:^\s*\|[-=]+>|^\s*\|<[-=]+|^\s*<[-=]+\||^\s*[-=]+>\|)/m.test(rawCode) ||
    (/^\s*\|\s*$/m.test(rawCode) && /^\s*(?:[-=]+>|<[-=]+)\s+/m.test(rawCode)) ||
    /\|\s*[-=]+>\s*\|/.test(rawCode) ||
    /->\|/.test(rawCode);

  if (!hasUnicodeLadder && !hasAsciiLadder) return rawCode;

  const rawLines = rawCode.split(/\r?\n/);

  // Phase 1: Try multi-participant column-based ladder parser
  const railLines = rawLines.filter((line) => {
    const stripped = line.replace(/[\s│|]/g, '');
    return stripped.length === 0 && (line.match(/[│|]/g) || []).length >= 2;
  });

  let railCols: number[] = [];
  if (railLines.length > 0) {
    const colFreq = new Map<number, number>();
    for (const rLine of railLines) {
      for (let i = 0; i < rLine.length; i++) {
        if (rLine[i] === '│' || rLine[i] === '|') {
          colFreq.set(i, (colFreq.get(i) || 0) + 1);
        }
      }
    }
    railCols = Array.from(colFreq.entries())
      .filter(([_col, count]) => count >= Math.min(2, railLines.length))
      .map(([col]) => col)
      .sort((a, b) => a - b);
  }

  if (railCols.length < 2) {
    const colFreq = new Map<number, number>();
    for (const line of rawLines) {
      for (let i = 0; i < line.length; i++) {
        if ('│|├┤┼'.includes(line.charAt(i))) {
          colFreq.set(i, (colFreq.get(i) || 0) + 1);
        }
      }
    }
    railCols = Array.from(colFreq.entries())
      .filter(([_col, count]) => count >= 3)
      .map(([col]) => col)
      .sort((a, b) => a - b);
  }

  if (railCols.length >= 2) {
    let headerLineIdx = -1;
    for (let i = 0; i < rawLines.length; i++) {
      const rawLine = rawLines[i];
      if (!rawLine) continue;
      const line = rawLine.trim();
      if (!line) continue;
      if (!/[─►◄│├┤┼]/.test(line) && !line.includes('--') && !line.includes('->')) {
        headerLineIdx = i;
        break;
      }
    }

    interface Participant {
      id: string;
      label: string;
      col: number;
    }
    const participants: Participant[] = [];
    const headerLine = headerLineIdx !== -1 ? (rawLines[headerLineIdx]?.trim() ?? '') : '';

    if (headerLine) {
      const tokens = headerLine.split(/\s{2,}/).map((t) => t.trim()).filter(Boolean);
      if (tokens.length === railCols.length) {
        for (let c = 0; c < tokens.length; c++) {
          const cleanName = tokens[c] ?? '';
          let alias = cleanName.replace(/\s*\([^)]*\)/g, '').replace(/[^a-zA-Z0-9_]/g, '');
          if (!alias || participants.some((p) => p.id === alias)) {
            alias = `P${c + 1}`;
          }
          participants.push({ id: alias, label: cleanName, col: railCols[c] ?? 0 });
        }
      } else {
        for (let c = 0; c < railCols.length; c++) {
          const col = railCols[c] ?? 0;
          const prevCol = c === 0 ? 0 : (railCols[c - 1] ?? 0);
          const nextCol = c === railCols.length - 1 ? headerLine.length : (railCols[c + 1] ?? 0);

          const leftBound = c === 0 ? 0 : Math.floor((prevCol + col) / 2);
          const rightBound = c === railCols.length - 1 ? headerLine.length : Math.floor((col + nextCol) / 2);

          const segment = headerLine.slice(leftBound, rightBound).trim();
          const cleanName = segment || `Participant_${c + 1}`;
          let alias = cleanName.replace(/\s*\([^)]*\)/g, '').replace(/[^a-zA-Z0-9_]/g, '');
          if (!alias || participants.some((p) => p.id === alias)) {
            alias = `P${c + 1}`;
          }
          participants.push({ id: alias, label: cleanName, col });
        }
      }
    } else {
      for (let c = 0; c < railCols.length; c++) {
        participants.push({ id: `P${c + 1}`, label: `Participant ${c + 1}`, col: railCols[c] ?? 0 });
      }
    }

    function getNearestParticipant(col: number): Participant {
      let closest: Participant = participants[0] ?? { id: 'P1', label: 'Participant 1', col: 0 };
      let minDiff = Math.abs(col - closest.col);
      for (let i = 1; i < participants.length; i++) {
        const p = participants[i];
        if (!p) continue;
        const diff = Math.abs(col - p.col);
        if (diff < minDiff) {
          minDiff = diff;
          closest = p;
        }
      }
      return closest;
    }

    interface SequenceMessage {
      kind: 'msg' | 'note';
      from?: string;
      to?: string;
      arrow?: '->>' | '-->>';
      text: string;
    }
    const sequenceItems: SequenceMessage[] = [];

    const startLine = headerLineIdx !== -1 ? headerLineIdx + 1 : 0;
    for (let i = startLine; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!line || !line.trim()) continue;

      const nonRailText = line.replace(/[\s│|]/g, '');
      if (!nonRailText) continue;

      // Forward arrow check: e.g. ──►, --->, ->|, >|
      const forwardArrowMatch = line.match(/(?:[─=-]{2,}[►>]|[─=-]*->\||[─=-]*>\|)/);
      const reverseArrowMatch = line.match(/(?:[◄<][─=-]{2,}|<[─=-]{2,}\|)/);

      if (forwardArrowMatch && forwardArrowMatch.index !== undefined) {
        const startRailMatch = line.match(/[│|├]/);
        const fromCol = startRailMatch && startRailMatch.index !== undefined ? startRailMatch.index : 0;
        const arrowHeadCol = forwardArrowMatch.index + forwardArrowMatch[0].length;

        const targetRailMatch = line.slice(forwardArrowMatch.index).match(/[│|┤]/);
        const toCol = targetRailMatch && targetRailMatch.index !== undefined
          ? forwardArrowMatch.index + targetRailMatch.index
          : arrowHeadCol;

        const fromPart = getNearestParticipant(fromCol);
        const toPart = getNearestParticipant(toCol);

        let msgText = line.replace(/^\s*[│|├]\s*(?:[─=-]{2,}|\s*)/, '');
        msgText = msgText.replace(/(?:[─=-]{2,}|->\||>\|)[\s\S]*$/, '').replace(/[│|├┤┼─]/g, '').trim();
        msgText = msgText.replace(/^\d+[\.\)]\s*/, '').trim();

        if (msgText && fromPart.id !== toPart.id) {
          sequenceItems.push({
            kind: 'msg',
            from: fromPart.id,
            to: toPart.id,
            arrow: '->>',
            text: msgText
          });
          continue;
        }
      }

      if (reverseArrowMatch && reverseArrowMatch.index !== undefined) {
        const arrowHeadCol = reverseArrowMatch.index;
        const targetPart = getNearestParticipant(arrowHeadCol);

        let rightCol = line.length - 1;
        for (let c = line.length - 1; c >= 0; c--) {
          if ('│|┤┼'.includes(line.charAt(c))) {
            rightCol = c;
            break;
          }
        }
        const sourcePart = getNearestParticipant(rightCol);

        let msgText = line.slice(reverseArrowMatch.index + reverseArrowMatch[0].length);
        msgText = msgText.replace(/(?:[─=]{2,}|-{2,})[\s\S]*$/, '').replace(/[│|├┤┼─]/g, '').trim();
        msgText = msgText.replace(/^\d+[\.\)]\s*/, '').trim();

        if (msgText && sourcePart.id !== targetPart.id) {
          sequenceItems.push({
            kind: 'msg',
            from: sourcePart.id,
            to: targetPart.id,
            arrow: '-->>',
            text: msgText
          });
          continue;
        }
      }

      // Check for participant notes (e.g. "│  │ ── 6. Extracts TGT & Caches in LSASS │")
      const noteMatch = line.match(/[│|]\s*[─-]{2,}\s*(.+?)(?:--\||──\||[│|]|\s*$)/);
      if (noteMatch && noteMatch[1]) {
        const pipeIdx = line.indexOf(noteMatch[0]);
        const targetPart = getNearestParticipant(pipeIdx);
        let noteText = noteMatch[1].trim();
        noteText = noteText.replace(/^\d+[\.\)]\s*/, '').trim();
        if (noteText) {
          sequenceItems.push({
            kind: 'note',
            to: targetPart.id,
            text: noteText
          });
          continue;
        }
      }
    }

    if (sequenceItems.length > 0) {
      const output: string[] = ['sequenceDiagram', '    autonumber'];
      for (let i = 0; i < participants.length; i++) {
        const p = participants[i];
        if (!p) continue;
        const role = i === 0 ? 'actor' : 'participant';
        output.push(`    ${role} ${p.id} as ${p.label}`);
      }
      for (const item of sequenceItems) {
        const cleanText = item.text.replace(/;/g, '#59;').replace(/"/g, '#34;');
        if (item.kind === 'msg') {
          output.push(`    ${item.from}${item.arrow}${item.to}: ${cleanText}`);
        } else if (item.kind === 'note') {
          output.push(`    Note over ${item.to}: ${cleanText}`);
        }
      }
      return output.join('\n');
    }
  }

  // Phase 2: Fallback to 2-participant handshake parser
  const lines = rawCode.split('\n');
  let clientLabel = '';
  let serverLabel = '';
  const messageLines: { type: 'out' | 'in' | 'note'; text: string }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (rawLine === undefined) continue;
    const line = rawLine.trim();
    if (!line) continue;

    if (/^(?:graph|flowchart)\s+[A-Za-z0-9_-]+/i.test(line)) continue;
    if (line === '---' || line.startsWith('%%')) continue;

    const bracketMatch = line.match(/^\[([^\]]+)\]$/);
    if (bracketMatch && bracketMatch[1]) {
      if (!clientLabel) {
        clientLabel = bracketMatch[1].trim();
      } else {
        messageLines.push({ type: 'note', text: bracketMatch[1].trim() });
      }
      continue;
    }

    if (/^\|+$/.test(line)) continue;

    const outMatch = line.match(/^\|?\s*[-=]+>\s*(.+)$/);
    if (outMatch && outMatch[1]) {
      const text = outMatch[1].trim();
      messageLines.push({ type: 'out', text });

      if (!serverLabel) {
        const fullMatch = text.match(/\bto\s+([A-Za-z0-9][\w\s\(\)\.\-]+)/i);
        if (fullMatch && fullMatch[1]) {
          serverLabel = fullMatch[1].trim();
        }
      }
      continue;
    }

    const inMatch = line.match(/^(?:\|?\s*<[-=]+|<[-=]+\|?)\s*(.+)$/);
    if (inMatch && inMatch[1]) {
      const text = inMatch[1].trim();
      messageLines.push({ type: 'in', text });
      continue;
    }

    if (!clientLabel && !line.includes('|')) {
      clientLabel = line;
      continue;
    }

    if (!line.startsWith('|')) {
      messageLines.push({ type: 'note', text: line });
    }
  }

  if (messageLines.length === 0) return rawCode;

  const clientName = clientLabel || 'Client';
  const serverName = serverLabel || 'Server';

  const output: string[] = ['sequenceDiagram', '    autonumber'];
  output.push(`    actor Client as ${clientName}`);
  output.push(`    participant Server as ${serverName}`);

  for (const item of messageLines) {
    const cleanText = item.text.replace(/;/g, '#59;').replace(/"/g, '#34;');
    if (item.type === 'out') {
      output.push(`    Client->>Server: ${cleanText}`);
    } else if (item.type === 'in') {
      output.push(`    Server-->>Client: ${cleanText}`);
    } else if (item.type === 'note') {
      output.push(`    Note over Client,Server: ${cleanText}`);
    }
  }

  return output.join('\n');
}

/**
 * Heals ASCII box diagrams (e.g. bordered with +---+ and |) into valid Mermaid flowcharts.
 * Handles vertical numbered pipelines, staged lifecycles, and comparison/inversion diagrams.
 */
export function healAsciiBoxDiagram(code: string): string {
  const isBox = /^\s*\+[-=+]+\+\s*$/m.test(code) && /^\s*\|/m.test(code);
  if (!isBox) return code;

  const lines = code.split(/\r?\n/);
  let title = '';
  const rawContentLines: string[] = [];
  let inHeader = false;
  let borderCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] || '';
    const trimmed = rawLine.trim();
    if (/^\+[-=+]+\+$/.test(trimmed)) {
      borderCount++;
      if (borderCount === 1) {
        inHeader = true;
      } else if (borderCount === 2) {
        inHeader = false;
      }
      continue;
    }

    // Capture text inside box without trimming leading/trailing whitespace
    const boxMatch = trimmed.match(/^\|(.*)\|$/);
    if (!boxMatch || boxMatch[1] === undefined) continue;
    const text = boxMatch[1];

    if (inHeader && !title) {
      if (text.trim()) title = text.trim();
    } else {
      rawContentLines.push(text);
    }
  }

  // Filter out leading/trailing whitespace lines
  while (rawContentLines.length > 0 && !rawContentLines[0]?.trim()) {
    rawContentLines.shift();
  }
  while (rawContentLines.length > 0 && !rawContentLines[rawContentLines.length - 1]?.trim()) {
    rawContentLines.pop();
  }

  if (rawContentLines.length === 0) return code;

  // Escape helper for Mermaid labels
  const sanitize = (s: string): string => {
    return s
      .replace(/"/g, "'")
      .replace(/<([^>]+)>/g, '&lt;$1&gt;')
      .replace(/\s*[-=]+>\s*/g, ' ➔ ');
  };

  // ---------------------------------------------------------------------------
  // Priority 0: Nested Sub-Boxes with Transition Connectors
  // ---------------------------------------------------------------------------
  const hasInnerBoxes = rawContentLines.some(l => /\+[-=+]+\+/.test(l));
  if (hasInnerBoxes) {
    const stages: string[][] = [];
    const transitions: string[] = [];
    let currentBoxLines: string[] = [];
    let inInnerBox = false;
    let currentTransitionLines: string[] = [];

    for (const rawLine of rawContentLines) {
      const trimmed = rawLine.trim();

      // Check for inner box border
      if (/\+[-=+]+\+/.test(trimmed)) {
        if (!inInnerBox) {
          // Opening an inner box
          inInnerBox = true;
          currentBoxLines = [];
          if (stages.length > 0) {
            transitions.push(currentTransitionLines.join(' ').trim());
            currentTransitionLines = [];
          }
        } else {
          // Closing an inner box
          inInnerBox = false;
          if (currentBoxLines.length > 0) {
            stages.push([...currentBoxLines]);
            currentBoxLines = [];
          }
        }
        continue;
      }

      if (inInnerBox) {
        // Content inside the inner box: strip outer box pipes and inner box pipes
        const innerMatch = trimmed.match(/^\|?\s*\|(.*)\|\s*\|?$/) || trimmed.match(/^\|(.*)\|$/);
        const text = innerMatch ? innerMatch[1]?.trim() : trimmed.replace(/^\|+|\|+$/g, '').trim();
        if (text && !/^\+[-=+]+\+$/.test(text)) {
          currentBoxLines.push(text);
        }
      } else {
        // Transition between boxes: e.g. "Protected by Domain DPAPI" or "|" or "v"
        const clean = trimmed.replace(/^\|+|\|+$/g, '').trim();
        if (clean && !/^[vV|]+$/.test(clean)) {
          currentTransitionLines.push(clean);
        }
      }
    }

    if (stages.length >= 2) {
      const out: string[] = ['graph TD'];
      const cleanTitle = (title || 'ARCHITECTURE FLOW').replace(/"/g, "'");
      out.push(`    subgraph "${cleanTitle}"`);
      out.push('        direction TB');

      const nodeIds: string[] = [];
      stages.forEach((stage, idx) => {
        const header = sanitize(stage[0] || `Stage ${idx + 1}`);
        const details = stage.slice(1).map(sanitize).join('<br/>');
        const label = details ? `<b>${header}</b><br/>${details}` : header;
        const id = `stage_${idx + 1}`;
        nodeIds.push(id);
        out.push(`        ${id}["${label}"]`);
      });

      for (let i = 0; i < stages.length - 1; i++) {
        const trans = transitions[i]
          ? `|"${sanitize(transitions[i]!).replace(/"/g, "'")}"|`
          : '';
        out.push(`        ${nodeIds[i]} -->${trans} ${nodeIds[i + 1]}`);
      }
      out.push('    end');
      return out.join('\n');
    }
  }

  // ---------------------------------------------------------------------------
  // Priority 1: Process Execution Tree (PID 1240 ... | +---> PID 1582 ...)
  // ---------------------------------------------------------------------------
  const hasProcessFork = rawContentLines.some(l => /\+[-=]+>\s*PID/i.test(l) || /\|\s*\+[-=]+>/i.test(l));
  if (hasProcessFork) {
    const parentLines: string[] = [];
    const childLines: string[] = [];
    let seenFork = false;

    for (const l of rawContentLines) {
      const trimmed = l.trim();
      if (!trimmed || trimmed === '|') continue;
      if (/\+[-=]+>/.test(trimmed)) {
        seenFork = true;
        childLines.push(trimmed.replace(/^\+[-=]+>\s*/, ''));
      } else if (seenFork) {
        childLines.push(trimmed);
      } else {
        parentLines.push(trimmed);
      }
    }

    if (parentLines.length > 0 && childLines.length > 0) {
      const out: string[] = ['graph TD'];
      const cleanTitle = (title || 'PROCESS EXECUTION TRACE').replace(/"/g, "'");
      out.push(`    subgraph "${cleanTitle}"`);
      out.push('        direction TB');

      const parentText = parentLines.map(sanitize).join('<br/>');
      const childText = childLines.map(sanitize).join('<br/>');

      out.push(`        proc_parent["${parentText}"]`);
      out.push(`        proc_child["${childText}"]`);
      out.push('        proc_parent -->|Fork &amp; Execute Subprocess| proc_child');
      out.push('    end');
      return out.join('\n');
    }
  }

  const contentLines = rawContentLines.map(l => l.trim()).filter(Boolean);

  // ---------------------------------------------------------------------------
  // Priority 2: Vertical Numbered Pipeline (1. ... or 1) ... with or without connectors)
  // ---------------------------------------------------------------------------
  const numberedLinesCount = contentLines.filter((l) => /^(?:(?:Step|Phase)\s+)?\d+[\.\):]\s+/i.test(l)).length;
  const isNumberedPipeline =
    numberedLinesCount >= 2 ||
    (numberedLinesCount >= 1 && contentLines.some((l) => /^[|vV]$/.test(l)));

  if (isNumberedPipeline) {
    const steps: string[] = [];
    let currentStep = '';
    for (const l of contentLines) {
      if (/^[|vV]$/.test(l)) continue;
      const stepMatch = l.match(/^(?:(?:Step|Phase)\s+)?\d+[\.\):]\s+(.*)$/i);
      if (stepMatch && stepMatch[1] !== undefined) {
        if (currentStep) {
          steps.push(currentStep);
        }
        currentStep = l;
      } else if (currentStep) {
        currentStep += ' ' + l;
      } else {
        steps.push(l);
      }
    }
    if (currentStep) {
      steps.push(currentStep);
    }

    if (steps.length >= 2) {
      const out: string[] = ['graph TD'];
      const cleanTitle = (title || 'PIPELINE').replace(/"/g, "'");
      out.push(`    subgraph "${cleanTitle}"`);
      out.push('        direction TB');
      for (let i = 0; i < steps.length; i++) {
        const stepText = sanitize(steps[i] || '');
        out.push(`        step_${i + 1}["${stepText}"]`);
      }
      for (let i = 0; i < steps.length - 1; i++) {
        out.push(`        step_${i + 1} --> step_${i + 2}`);
      }
      out.push('    end');
      return out.join('\n');
    }
  }

  // ---------------------------------------------------------------------------
  // Priority 3: Staged flow with bracketed stages or colons ([1. Discovery] --> ...)
  // ---------------------------------------------------------------------------
  const isStageList =
    contentLines.length >= 2 &&
    contentLines.every(
      (l) => /(?:\[[^\]]+\]|[\w\s\.\d]+:)\s*[-=]+>\s*.+/.test(l) || !l
    );
  if (isStageList) {
    const out: string[] = ['graph TD'];
    const cleanTitle = (title || 'WORKFLOW').replace(/"/g, "'");
    out.push(`    subgraph "${cleanTitle}"`);
    out.push('        direction TB');
    const nodeIds: string[] = [];

    contentLines.forEach((l, idx) => {
      const arrowMatch = l.match(/^(?:\[([^\]]+)\]|([^:]+):)\s*[-=]+>\s*(.+)$/);
      if (arrowMatch) {
        const stage = sanitize(arrowMatch[1] || arrowMatch[2] || `Stage ${idx + 1}`);
        const desc = sanitize(arrowMatch[3] || '');
        const id = `node_${idx + 1}`;
        nodeIds.push(id);
        out.push(`        ${id}["<b>${stage}</b><br/>${desc}"]`);
      }
    });

    for (let i = 0; i < nodeIds.length - 1; i++) {
      out.push(`        ${nodeIds[i]} --> ${nodeIds[i + 1]}`);
    }
    out.push('    end');
    return out.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Priority 4: Comparison / Inversion flow (Legitimate SAML: ... ---> ...)
  // ---------------------------------------------------------------------------
  const isComparison =
    contentLines.length >= 2 &&
    contentLines.every((l) => /:\s*.*[-=]+>/i.test(l) || !l);
  if (isComparison) {
    const out: string[] = ['graph TD'];
    const cleanTitle = (title || 'COMPARISON').replace(/"/g, "'");
    out.push(`    subgraph "${cleanTitle}"`);
    out.push('        direction TB');

    contentLines.forEach((l, idx) => {
      const parts = l.split(/[-=]+>/);
      if (parts.length === 2 && parts[0] !== undefined && parts[1] !== undefined) {
        const left = parts[0].trim();
        const right = parts[1].trim();
        const idL = `c_${idx + 1}_a`;
        const idR = `c_${idx + 1}_b`;
        out.push(`        ${idL}["${sanitize(left)}"] --> ${idR}["${sanitize(right)}"]`);
      }
    });
    out.push('    end');
    return out.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Priority 5: Key-Value / Architectural Overview Card (Attack Vector: ...)
  // ---------------------------------------------------------------------------
  const isKeyValueList =
    contentLines.length >= 2 &&
    contentLines.every((l) => /^[^:]+:\s*.+$/.test(l) && !/[-=]+>/.test(l));
  if (isKeyValueList) {
    const out: string[] = ['graph TD'];
    const cleanTitle = (title || 'OVERVIEW').replace(/"/g, "'");
    out.push(`    subgraph "${cleanTitle}"`);
    out.push('        direction TB');

    const nodeIds: string[] = [];
    contentLines.forEach((l, idx) => {
      const colonIdx = l.indexOf(':');
      const key = sanitize(l.slice(0, colonIdx).trim());
      const val = sanitize(l.slice(colonIdx + 1).trim());
      const id = `item_${idx + 1}`;
      nodeIds.push(id);
      out.push(`        ${id}["<b>${key}</b><br/>${val}"]`);
    });

    for (let i = 0; i < nodeIds.length - 1; i++) {
      out.push(`        ${nodeIds[i]} --> ${nodeIds[i + 1]}`);
    }
    out.push('    end');
    return out.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Priority 6: Horizontal Pipeline (Col 1 ---> Col 2 ---> Col 3)
  // ---------------------------------------------------------------------------
  const firstLine = rawContentLines[0] || '';
  const arrowRegex = /[-=]{2,}>/g;
  const arrowMatches: { start: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = arrowRegex.exec(firstLine)) !== null) {
    arrowMatches.push({ start: m.index, end: m.index + m[0].length });
  }

  if (arrowMatches.length >= 1 && arrowMatches[0] !== undefined) {
    // Determine column intervals based on arrow endpoints
    const colIntervals: { start: number; end: number }[] = [];
    colIntervals.push({ start: 0, end: arrowMatches[0].end });

    for (let k = 0; k < arrowMatches.length - 1; k++) {
      const curr = arrowMatches[k];
      const next = arrowMatches[k + 1];
      if (curr && next) {
        colIntervals.push({ start: curr.end, end: next.end });
      }
    }
    const lastArrow = arrowMatches[arrowMatches.length - 1];
    if (lastArrow) {
      colIntervals.push({ start: lastArrow.end, end: 9999 });
    }

    const columns: string[][] = colIntervals.map(() => []);

    for (const l of rawContentLines) {
      if (/^\s*[|vV\s]+\s*$/.test(l)) continue;
      colIntervals.forEach((interval, colIdx) => {
        const chunk = l.slice(interval.start, interval.end).trim();
        const cleanChunk = chunk.replace(/[-=]{2,}>/g, '').trim();
        if (cleanChunk && columns[colIdx]) {
          columns[colIdx].push(cleanChunk);
        }
      });
    }

    const validCols = columns.filter(col => col.length > 0);
    if (validCols.length >= 2) {
      const out: string[] = ['graph LR'];
      const cleanTitle = (title || 'SYSTEM PIPELINE').replace(/"/g, "'");
      out.push(`    subgraph "${cleanTitle}"`);
      out.push('        direction LR');

      const nodeIds: string[] = [];
      validCols.forEach((col, idx) => {
        const header = sanitize(col[0] || `Node ${idx + 1}`);
        const details = col.slice(1).map(sanitize).join('<br/>');
        const label = details ? `<b>${header}</b><br/>${details}` : header;
        const id = `node_${idx + 1}`;
        nodeIds.push(id);
        out.push(`        ${id}["${label}"]`);
      });

      for (let i = 0; i < nodeIds.length - 1; i++) {
        out.push(`        ${nodeIds[i]} --> ${nodeIds[i + 1]}`);
      }
      out.push('    end');
      return out.join('\n');
    }
  }

  // ---------------------------------------------------------------------------
  // Priority 7: Vertical Pipeline with connectors (| and v/V)
  // ---------------------------------------------------------------------------
  const hasVerticalConnectors = rawContentLines.some(l => /^\s*[vV]\s*$/.test(l));
  if (hasVerticalConnectors) {
    const stages: string[][] = [];
    let currentStage: string[] = [];

    for (const l of rawContentLines) {
      const trimmed = l.trim();
      if (/^[|vV\s]+$/.test(trimmed) && /[vV]/.test(trimmed)) {
        if (currentStage.length > 0) {
          stages.push([...currentStage]);
          currentStage = [];
        }
        continue;
      }
      if (trimmed === '|' || !trimmed) continue;
      currentStage.push(trimmed);
    }
    if (currentStage.length > 0) {
      stages.push([...currentStage]);
    }

    if (stages.length >= 2) {
      const out: string[] = ['graph TD'];
      const cleanTitle = (title || 'EXECUTION CHAIN').replace(/"/g, "'");
      out.push(`    subgraph "${cleanTitle}"`);
      out.push('        direction TB');

      const stageIds: string[] = [];
      stages.forEach((stage, idx) => {
        const header = sanitize(stage[0] || `Stage ${idx + 1}`);
        const details = stage.slice(1).map(sanitize).join('<br/>');
        const label = details ? `<b>${header}</b><br/>${details}` : header;
        const id = `stage_${idx + 1}`;
        stageIds.push(id);
        out.push(`        ${id}["${label}"]`);
      });

      for (let i = 0; i < stageIds.length - 1; i++) {
        out.push(`        ${stageIds[i]} --> ${stageIds[i + 1]}`);
      }
      out.push('    end');
      return out.join('\n');
    }
  }

  // ---------------------------------------------------------------------------
  // Priority 7.5: Tabular Grid Comparison Card
  // ---------------------------------------------------------------------------
  const multiColCount = contentLines.filter(l => l.trim().split(/\s{2,}/).length >= 3).length;
  if (multiColCount >= 2 && contentLines.length >= 2) {
    const headerLine = contentLines[0]!.trim();
    const headerCols = headerLine.split(/\s{2,}/);
    if (headerCols.length >= 3) {
      // Find start indices of columns in header
      const colStarts: number[] = [0];
      let searchFrom = 0;
      for (let c = 1; c < headerCols.length; c++) {
        const idx = headerLine.indexOf(headerCols[c]!, searchFrom);
        colStarts.push(idx !== -1 ? idx : searchFrom);
        if (idx !== -1) searchFrom = idx + headerCols[c]!.length;
      }

      let html = `<div class="table-container">\n<table>\n`;
      if (title) html += `<caption><strong>${sanitize(title)}</strong></caption>\n`;
      html += `<thead>\n<tr>\n${headerCols.map(c => `  <th>${sanitize(c.trim())}</th>`).join('\n')}\n</tr>\n</thead>\n`;
      html += `<tbody>\n`;
      for (let r = 1; r < contentLines.length; r++) {
        const row = contentLines[r]!;
        const rowCells: string[] = [];
        for (let c = 0; c < colStarts.length; c++) {
          const start = (c === 0) ? 0 : colStarts[c]!;
          if (c === colStarts.length - 1) {
            let actualStart = start;
            if (row[actualStart] && row[actualStart] !== ' ') {
              for (let d = 1; d <= 4; d++) {
                if (row[actualStart - d] === ' ') { actualStart = actualStart - d + 1; break; }
                if (row[actualStart + d] === ' ') { actualStart = actualStart + d + 1; break; }
              }
            }
            rowCells.push(row.slice(actualStart).trim());
          } else {
            const nextColHeaderStart = colStarts[c + 1]!;
            let splitPoint = nextColHeaderStart;
            if (row[splitPoint] !== ' ') {
              for (let d = 1; d <= 4; d++) {
                if (row[splitPoint - d] === ' ') { splitPoint = splitPoint - d; break; }
                if (row[splitPoint + d] === ' ') { splitPoint = splitPoint + d; break; }
              }
            }
            let actualStart = start;
            if (c > 0 && row[actualStart] && row[actualStart] !== ' ') {
              for (let d = 1; d <= 4; d++) {
                if (row[actualStart - d] === ' ') { actualStart = actualStart - d + 1; break; }
                if (row[actualStart + d] === ' ') { actualStart = actualStart + d + 1; break; }
              }
            }
            rowCells.push(row.slice(actualStart, splitPoint).trim());
          }
        }
        html += `<tr>\n${rowCells.map(c => `  <td>${sanitize(c.trim())}</td>`).join('\n')}\n</tr>\n`;
      }
      html += `</tbody>\n</table>\n</div>`;
      return html;
    }
  }

  // ---------------------------------------------------------------------------
  // Priority 8: General Titled Box / Sequential Fallback
  // ---------------------------------------------------------------------------
  if (contentLines.length >= 2 && title) {
    const out: string[] = ['graph TD'];
    const cleanTitle = title.replace(/"/g, "'");
    out.push(`    subgraph "${cleanTitle}"`);
    out.push('        direction TB');
    const nodeIds: string[] = [];
    contentLines.forEach((l, idx) => {
      const cleanLine = sanitize(l.replace(/^[-*•]\s+/, ''));
      const id = `item_${idx + 1}`;
      nodeIds.push(id);
      out.push(`        ${id}["${cleanLine}"]`);
    });
    for (let i = 0; i < nodeIds.length - 1; i++) {
      out.push(`        ${nodeIds[i]} --> ${nodeIds[i + 1]}`);
    }
    out.push('    end');
    return out.join('\n');
  }

  return code;
}

/**
 * Heals chained ASCII flowchart arrows and vertical ASCII branch connectors
 * (e.g. [Node A] ---> Intermediate Action ---> [Node B] with vertical | and v connectors)
 */
export function healAsciiFlowchartChains(raw: string): string {
  let code = raw;
  const hasChains = /\[[^\]\n\r]+\]\s*[-=]+>\s*[^\[\n\r]+?\s*[-=]+>\s*\[/m.test(code);
  const hasVerticalArt =
    /^\s*\|\s*$\r?\n\s*[vV]\s*$\r?\n\s*\[/m.test(code) ||
    /^\s*\|\s*\r?\n\s*[vV]\s*\r?\n\s*\[/m.test(code);

  if (!hasChains && !hasVerticalArt) return code;

  const lines = code.split(/\r?\n/).map(l => l.trimEnd());
  const headerLine = lines.find(l => /^(?:flowchart|graph)\s+/i.test(l.trim()));
  const header = headerLine ? headerLine.trim() : 'flowchart TD';

  const bodyLines = lines.filter(l => !/^(?:flowchart|graph)\s+/i.test(l.trim()));

  let sourceNode = '';
  let intermediateNode = '';
  let targetNode = '';
  let branchTargetNode = '';

  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i] || '';
    const chainMatch = line.match(/^\s*\[([^\]]+)\]\s*[-=]+>\s*(.+?)\s*[-=]+>\s*\[([^\]]+)\]\s*$/);
    if (chainMatch) {
      sourceNode = chainMatch[1]!.trim();
      intermediateNode = chainMatch[2]!.trim();
      targetNode = chainMatch[3]!.trim();
      continue;
    }

    if (/^\s*\[([^\]]+)\]\s*$/.test(line)) {
      const bMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (bMatch) {
        branchTargetNode = bMatch[1]!.trim();
      }
    }
  }

  if (sourceNode && targetNode) {
    const out: string[] = [header];
    const sId = 'node_1';
    const tId = 'node_2';
    const cleanLabel = intermediateNode.replace(/"/g, "'");
    out.push(`    ${sId}["${sourceNode}"] -->|"${cleanLabel}"| ${tId}["${targetNode}"]`);

    if (branchTargetNode) {
      const bId = 'node_3';
      out.push(`    ${tId} --> ${bId}["${branchTargetNode}"]`);
    }

    return out.join('\n');
  }

  return code;
}

/**
 * Heals ASCII Timeline representations into clean Mermaid flowcharts.
 * (e.g. Timeline: Title followed by [Hour X] or Hour X: stages)
 */
export function healTimelineDiagram(raw: string): string {
  const isTimelineHeader = /^\s*Timeline\s*:\s*(.+)$/im.test(raw);
  if (!isTimelineHeader) return raw;

  const lines = raw.split(/\r?\n/).map(l => l.trimEnd());
  const headerMatch = lines[0]?.match(/^\s*Timeline\s*:\s*(.+)$/i);
  const title = (headerMatch ? headerMatch[1]!.trim() : 'TIMELINE').replace(/"/g, "'");

  const stages: { label: string; details: string[] }[] = [];
  let currentStage: { label: string; details: string[] } | null = null;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] || '';
    const trimmed = line.trim();
    if (!trimmed) continue;

    const stageMatch = trimmed.match(/^(?:\[([^\]]+)\]|([A-Za-z0-9\s:_-]+?):)\s*(.+)$/);
    if (stageMatch) {
      if (currentStage) stages.push(currentStage);
      const timeTag = (stageMatch[1] || stageMatch[2] || '').trim();
      const desc = (stageMatch[3] || '').trim().replace(/\s*[-=]{2,}>\s*/g, ' &bull; ');
      currentStage = {
        label: timeTag,
        details: [desc]
      };
      continue;
    }

    if (currentStage) {
      currentStage.details.push(trimmed.replace(/\s*[-=]{2,}>\s*/g, ' &bull; '));
    }
  }
  if (currentStage) stages.push(currentStage);

  if (stages.length >= 2) {
    const out: string[] = ['flowchart TD'];
    out.push(`    subgraph "${title}"`);
    out.push('        direction TB');

    const nodeIds: string[] = [];
    stages.forEach((s, idx) => {
      const id = `step_${idx + 1}`;
      nodeIds.push(id);
      const cleanHeader = s.label.replace(/"/g, "'");
      const cleanDetails = s.details.join('<br/>').replace(/"/g, "'");
      out.push(`        ${id}["${cleanHeader}<br/>${cleanDetails}"]`);
    });

    for (let i = 0; i < nodeIds.length - 1; i++) {
      out.push(`        ${nodeIds[i]} --> ${nodeIds[i + 1]}`);
    }
    out.push('    end');
    return out.join('\n');
  }

  return raw;
}

/**
 * Heals bare bracket nodes without IDs in flowcharts/graphs and strips stray vertical pipe spacer lines.
 */
export function healBareBracketNodes(code: string): string {
  const header = getFirstDiagramHeader(code);
  if (header !== 'flowchart' && header !== 'graph') return code;

  code = code.replace(/^\s*\|\s*$/gm, '');

  // Heal parenthesized or bracketed arrow labels in flowcharts/graphs:
  // e.g. ---(SMB NTLM Auth)---> or --(label)--> or -(label)-> or ===(label)===> or <---(label)--->
  code = code.replace(/<[-=]+(?:\(([^)\n\r]+)\)|\[([^\]\n\r]+)\])[-=]*>/g, '<-->|"$1$2"|');
  code = code.replace(/[-=]+(?:\(([^)\n\r]+)\)|\[([^\]\n\r]+)\])[-=]*>/g, '-->|"$1$2"|');
  code = code.replace(/-\.-+(?:\(([^)\n\r]+)\)|\[([^\]\n\r]+)\])[-\.]*>/g, '-.->|"$1$2"|');

  let counter = 1;
  const labelToId = new Map<string, string>();
  const getIdForLabel = (label: string): string => {
    const trimmed = label.trim();
    if (!labelToId.has(trimmed)) {
      labelToId.set(trimmed, `node_${counter++}`);
    }
    return labelToId.get(trimmed)!;
  };

  code = code.replace(/^(\s*)\[([^\]\n\r]+)\]/gm, (_m, indent, label) => {
    const id = getIdForLabel(label);
    return `${indent}${id}["${label.trim()}"]`;
  });

  code = code.replace(/((?:<-->|-->|==>|-\.->|---\s*)\s*(?:\|[^|\n\r]+\|\s*)?|--\s*(?:"[^"]*"|'[^']*'|[^-\n\r>]+)\s*-->\s*)\s*\[([^\]\n\r]+)\]/g, (_m, arrow, label) => {
    const id = getIdForLabel(label);
    return `${arrow.trimEnd()} ${id}["${label.trim()}"]`;
  });

  // Ensure unquoted pipe edge labels are quoted so parentheses/brackets inside them do not break Mermaid
  code = code.replace(/((?:<-->|<==>|-->|==>|-\.->|---\s*)\s*)\|([^"|\n\r]+)\|/g, (_m, arrow, label) => {
    return `${arrow}|"${label.trim().replace(/"/g, "'")}"|`;
  });

  return code;
}

/**
 * Balances Markdown table delimiter rows (e.g. | :--- | :--- |) when LLM output emits
 * an unequal number of delimiter columns compared to table header columns.
 * GFM strictly rejects tables where delimiter column count != header column count.
 */
export function balanceMarkdownTableDelimiters(prose: string): string {
  return prose.replace(/^(\|[^\n]+\|)\r?\n(\|[ \t]*:?---+:?[ \t]*(?:\|[ \t]*:?---+:?[ \t]*)+\|)/gm, (match, headerLine, delimLine) => {
    const headerCols = headerLine.split('|').slice(1, -1).length;
    const delimCols = delimLine.split('|').slice(1, -1).length;
    if (delimCols !== headerCols && headerCols > 0) {
      const fixedDelim = '| ' + Array(headerCols).fill(':---').join(' | ') + ' |';
      return `${headerLine}\n${fixedDelim}`;
    }
    return match;
  });
}

/**
 * Promotes outer code fences from 3 backticks to 4 backticks if they enclose inner code fences.
 * Prevents markdown parsers from closing the outer block on an inner fence.
 */
export function upgradeNestedCodeFences(md: string): string {
  const lines = md.split('\n');
  const result: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const openMatch = line.match(/^(\s*)(`{3,}|~{3,})([a-zA-Z0-9_-]*)/);
    if (!openMatch || !openMatch[2]) {
      result.push(line);
      i++;
      continue;
    }

    const indent = openMatch[1] ?? '';
    const fenceChar = openMatch[2].charAt(0);
    const fenceLen = openMatch[2].length;
    const lang = openMatch[3] ?? '';

    // Check if this is an outer container block that might wrap other code fences
    if (lang && ['markdown', 'text', 'plaintext', 'console', 'bash'].includes(lang.toLowerCase())) {
      let hasInnerFences = false;
      let innerCount = 0;
      let closeIdx = -1;
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j] ?? '';
        const nextMatch = nextLine.match(/^(\s*)(`{3,}|~{3,})([a-zA-Z0-9_-]*)/);
        if (nextMatch && nextMatch[2] && nextMatch[2].charAt(0) === fenceChar && nextMatch[2].length === fenceLen) {
          if (nextMatch[3]) {
            innerCount++;
            hasInnerFences = true;
          } else {
            if (innerCount > 0) {
              innerCount--;
            } else {
              closeIdx = j;
              break;
            }
          }
        }
        j++;
      }

      if (hasInnerFences && closeIdx !== -1) {
        // Upgrade outer opening and closing fences to fenceLen + 1 backticks (e.g. 4 backticks)
        const outerFence = fenceChar.repeat(fenceLen + 1);
        result.push(`${indent}${outerFence}${lang}`);
        for (let k = i + 1; k < closeIdx; k++) {
          result.push(lines[k] ?? '');
        }
        result.push(`${indent}${outerFence}`);
        i = closeIdx + 1;
        continue;
      }
    }

    result.push(line);
    i++;
  }

  return result.join('\n');
}

/**
 * Applies a prose transformation function strictly outside fenced code blocks.
 * Uses a line-by-line state machine respecting code fence lengths to avoid splitting on nested fences.
 */
export function transformOutsideCodeFences(md: string, fn: (prose: string) => string): string {
  const lines = md.split('\n');
  const result: string[] = [];
  let proseBuffer: string[] = [];
  let inCodeBlock = false;
  let codeFenceLength = 0;
  let codeFenceChar = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const match = line.match(/^(\s*)(`{3,}|~{3,})/);
    if (!inCodeBlock) {
      if (match && match[2]) {
        if (proseBuffer.length > 0) {
          result.push(fn(proseBuffer.join('\n')));
          proseBuffer = [];
        }
        inCodeBlock = true;
        codeFenceLength = match[2].length;
        codeFenceChar = match[2].charAt(0);
        result.push(line);
      } else {
        proseBuffer.push(line);
      }
    } else {
      result.push(line);
      if (match && match[2] && match[2].charAt(0) === codeFenceChar && match[2].length >= codeFenceLength) {
        inCodeBlock = false;
        codeFenceLength = 0;
        codeFenceChar = '';
      }
    }
  }

  if (proseBuffer.length > 0) {
    result.push(fn(proseBuffer.join('\n')));
  }

  return result.join('\n');
}

/**
 * Rescues unrendered Markdown tables that ended up inside <p>...</p> tags due to
 * GFM syntax quirks or LLM column mismatches, and converts them to responsive HTML tables.
 */
export function healUnrenderedTableInHtml(html: string): string {
  return html.replace(/<p>\s*>?\s*(\|[\s\S]+?\|)\s*(?:<br\s*\/?>)?\s*<\/p>/gi, (match, tableContent) => {
    // Strip trailing/leading br tags per line
    const rawLines = tableContent
      .split(/\r?\n/)
      .map((l: string) => l.trim().replace(/^<br\s*\/?>|<br\s*\/?>$/gi, '').trim())
      .filter(Boolean);
    if (rawLines.length < 3) return match;
    const headerLine = rawLines[0] || '';
    const delimLine = rawLines[1] || '';
    if (!headerLine.includes('|') || !delimLine.includes('---')) return match;

    const headerCols = headerLine.split('|').slice(1, -1).map((c: string) => c.trim());
    if (headerCols.length === 0) return match;
    const bodyLines = rawLines.slice(2);

    let tableHtml = '<div class="table-container">\n<table>\n<thead>\n<tr>\n';
    headerCols.forEach((c: string) => {
      tableHtml += `  <th>${c}</th>\n`;
    });
    tableHtml += '</tr>\n</thead>\n<tbody>\n';

    bodyLines.forEach((row: string) => {
      if (!row.includes('|')) return;
      const cols = row.split('|').slice(1, -1).map((c: string) => c.trim());
      tableHtml += '<tr>\n';
      headerCols.forEach((_: string, idx: number) => {
        tableHtml += `  <td>${cols[idx] || ''}</td>\n`;
      });
      tableHtml += '</tr>\n';
    });

    tableHtml += '</tbody>\n</table>\n</div>';
    return tableHtml;
  });

  // 2. Tab-separated plain-text tables trapped in <p>...</p> tags
  html = html.replace(/<p>\s*([^\t\n<]+(?:\t[^\t\n<]+){2,}(?:<br\s*\/?>|\n)[^\t\n<]+(?:\t[^\t\n<]+){2,}[\s\S]*?)<\/p>/gi, (match, tableContent) => {
    const rawLines = tableContent
      .split(/<br\s*\/?>|\r?\n/)
      .map((l: string) => l.trim())
      .filter(Boolean);
    if (rawLines.length < 2) return match;
    const rows = rawLines.map((l: string) => l.split('\t').map((c: string) => c.trim()));
    const colCount = rows[0].length;
    if (colCount < 3 || !rows.every((r: string[]) => r.length === colCount)) return match;
    let tableHtml = '<div class="table-container">\n<table>\n<thead>\n<tr>\n';
    rows[0].forEach((c: string) => {
      tableHtml += `  <th>${c}</th>\n`;
    });
    tableHtml += '</tr>\n</thead>\n<tbody>\n';
    rows.slice(1).forEach((r: string[]) => {
      tableHtml += '<tr>\n';
      r.forEach((c: string) => {
        tableHtml += `  <td>${c}</td>\n`;
      });
      tableHtml += '</tr>\n';
    });
    tableHtml += '</tbody>\n</table>\n</div>';
    return tableHtml;
  });

  return html;
}

/**
 * Transforms GitHub/Starlight alert callouts (> [!WARNING], > [!IMPORTANT], > [!NOTE], etc.)
 * into accessible, styled callout cards with icons and headers.
 */
export function transformCalloutAlerts(html: string): string {
  const alertConfig: Record<string, { title: string; class: string; svg: string }> = {
    warning: {
      title: 'Warning',
      class: 'callout-warning',
      svg: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0 1 14.082 15H1.918a1.75 1.75 0 0 1-1.543-2.575Zm1.763.707a.25.25 0 0 0-.44 0L1.698 13.132a.25.25 0 0 0 .22.368h12.164a.25.25 0 0 0 .22-.368Zm.53 3.996v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z"/></svg>'
    },
    important: {
      title: 'Important',
      class: 'callout-important',
      svg: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.5 7.75A.75.75 0 0 1 7.25 7h1a.75.75 0 0 1 .75.75v2.75h.25a.75.75 0 0 1 0 1.5h-2.5a.75.75 0 0 1 0-1.5h.25v-2h-.25a.75.75 0 0 1-.75-.75ZM8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"/></svg>'
    },
    note: {
      title: 'Note',
      class: 'callout-note',
      svg: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.5 7.75A.75.75 0 0 1 7.25 7h1a.75.75 0 0 1 .75.75v2.75h.25a.75.75 0 0 1 0 1.5h-2.5a.75.75 0 0 1 0-1.5h.25v-2h-.25a.75.75 0 0 1-.75-.75ZM8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"/></svg>'
    },
    caution: {
      title: 'Caution',
      class: 'callout-caution',
      svg: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M4.47.22A.749.749 0 0 1 5 0h6c.199 0 .389.079.53.22l4.25 4.25c.141.14.22.331.22.53v6a.749.749 0 0 1-.22.53l-4.25 4.25A.749.749 0 0 1 11 16H5a.749.749 0 0 1-.53-.22L.22 11.53A.749.749 0 0 1 0 11V5c0-.199.079-.389.22-.53Zm.84 1.28L1.5 5.31v5.38l3.81 3.81h5.38l3.81-3.81V5.31L10.69 1.5ZM8 4a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 8 4Zm0 8a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"/></svg>'
    },
    tip: {
      title: 'Tip',
      class: 'callout-tip',
      svg: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M8 1.5c-2.363 0-4 1.69-4 3.75 0 .984.424 1.625.984 2.304l.214.253c.223.264.47.556.673.848.284.411.537.896.621 1.49a.75.75 0 0 1-1.484.21c-.04-.28-.21-.6-.464-.967a8.66 8.66 0 0 0-.648-.816l-.213-.254C3.003 7.502 2.5 6.64 2.5 5.25 2.5 2.38 4.887 0 8 0s5.5 2.38 5.5 5.25c0 1.39-.503 2.252-1.163 3.037l-.213.254c-.208.246-.427.525-.648.816-.254.368-.424.688-.464.968a.75.75 0 0 1-1.484-.211c.084-.593.337-1.078.621-1.489.203-.292.45-.584.673-.848l.214-.253c.56-.679.984-1.32.984-2.304 0-2.06-1.637-3.75-4-3.75ZM6 11.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 0 1.5h-2.5a.75.75 0 0 1-.75-.75Zm.75 2.25a.75.75 0 0 0 0 1.5h1.5a.75.75 0 0 0 0-1.5h-1.5Z"/></svg>'
    }
  };

  return html.replace(
    /<blockquote>\s*(?:<p>\s*)?\[!(WARNING|IMPORTANT|NOTE|CAUTION|TIP)\](?:\s*<\/p>\s*<p>|\s*<br\s*\/?>|\s*\n)?([\s\S]*?)<\/blockquote>/gi,
    (_match, typeRaw, bodyHtml) => {
      const type = typeRaw.toLowerCase();
      const cfg = alertConfig[type] || alertConfig.warning!;
      let cleanBody = bodyHtml.trim();
      if (!cleanBody.startsWith('<p>')) {
        cleanBody = `<p>${cleanBody}`;
      }
      if (!cleanBody.endsWith('</p>')) {
        cleanBody = `${cleanBody}</p>`;
      }
      return `<div class="callout-card ${cfg.class}">\n  <div class="callout-header">\n    <span class="callout-icon">${cfg.svg}</span>\n    <strong class="callout-title">${cfg.title}</strong>\n  </div>\n  <div class="callout-body">\n    ${cleanBody}\n  </div>\n</div>`;
    }
  );
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Strips the 60px background grid layer from generated thumbnail PNGs and flattens
 * any semi-transparent pixels onto the solid dark card background so light themes
 * or image lightboxes never bleed through grid lines.
 */
export function stripThumbnailGridLayer(buf: Buffer): Buffer {
  try {
    if (buf.length < 32 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
      return buf;
    }
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    const bitDepth = buf.readUInt8(24);
    const ct = buf.readUInt8(25);
    if (bitDepth !== 8 || (ct !== 6 && ct !== 2) || w < 240 || h < 240) {
      return buf;
    }
    const bpp = ct === 6 ? 4 : 3;

    let pos = 8;
    const idat: Buffer[] = [];
    while (pos + 12 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (type === 'IDAT') idat.push(buf.subarray(pos + 8, pos + 8 + len));
      pos += 12 + len;
    }
    if (idat.length === 0) return buf;

    const dec = zlib.inflateSync(Buffer.concat(idat));
    const stride = 1 + w * bpp;
    if (dec.length < h * stride) return buf;

    const unc = Buffer.alloc(w * h * bpp);
    const prev = Buffer.alloc(w * bpp);
    const curr = Buffer.alloc(w * bpp);

    for (let y = 0; y < h; y++) {
      const f = dec[y * stride]!;
      const src = dec.subarray(y * stride + 1, (y + 1) * stride);
      for (let x = 0; x < w * bpp; x++) {
        const r = src[x]!;
        const l = x >= bpp ? curr[x - bpp]! : 0;
        const u = prev[x]!;
        const ul = x >= bpp ? prev[x - bpp]! : 0;
        let v = r;
        if (f === 1) v = (r + l) & 0xff;
        else if (f === 2) v = (r + u) & 0xff;
        else if (f === 3) v = (r + ((l + u) >> 1)) & 0xff;
        else if (f === 4) {
          const p = l + u - ul;
          const pa = Math.abs(p - l), pb = Math.abs(p - u), pc = Math.abs(p - ul);
          v = (r + ((pa <= pb && pa <= pc) ? l : (pb <= pc ? u : ul))) & 0xff;
        }
        curr[x] = v;
      }
      curr.copy(unc, y * w * bpp);
      curr.copy(prev);
    }

    // Verify uniform dark card background at (50, 50), (55, 55), (40, 50), (50, 40)
    // and consistent 60px minor grid at (60,50), (180,50), (50,60), (50,180), plus optional 120px major grid
    const pxAt = (px: number, py: number) => {
      const idx = (py * w + px) * bpp;
      return [unc[idx]!, unc[idx + 1]!, unc[idx + 2]!, bpp === 4 ? unc[idx + 3]! : 255] as const;
    };
    const sameColor = (
      a: readonly [number, number, number, number],
      b: readonly [number, number, number, number],
      tolRgb = 4,
      tolA = 10
    ) => Math.abs(a[0] - b[0]) <= tolRgb && Math.abs(a[1] - b[1]) <= tolRgb && Math.abs(a[2] - b[2]) <= tolRgb && Math.abs(a[3] - b[3]) <= tolA;

    const bgPx = pxAt(50, 50);
    const [bgR, bgG, bgB] = bgPx;
    if (![pxAt(55, 55), pxAt(40, 50), pxAt(50, 40)].every((p) => sameColor(p, bgPx, 3, 5))) {
      return buf;
    }

    const g1 = pxAt(60, 50);
    const hasMinorGrid = [pxAt(180, 50), pxAt(50, 60), pxAt(50, 180)].every((p) => sameColor(p, g1));
    const gridDiffersFromBg = hasMinorGrid && !sameColor(g1, bgPx, 3, 5);

    const g2 = pxAt(120, 50);
    const hasMajorGrid = hasMinorGrid && sameColor(g2, pxAt(240, 50)) && !sameColor(g2, bgPx, 3, 5);

    if (!gridDiffersFromBg && ct === 2) {
      return buf;
    }

    const outStride = 1 + w * 3;
    const outRaw = Buffer.alloc(h * outStride);
    let modified = false;

    for (let y = 0; y < h; y++) {
      const rowBase = y * outStride;
      outRaw[rowBase] = 1; // Sub filter
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * bpp;
        let r = unc[i]!, g = unc[i + 1]!, b = unc[i + 2]!;
        const a = bpp === 4 ? unc[i + 3]! : 255;

        const onGridLine = (x % 60 === 0 || y % 60 === 0);
        const curPx = [r, g, b, a] as const;
        const isGridPixel = gridDiffersFromBg && onGridLine && (
          sameColor(curPx, g1) || (hasMajorGrid && sameColor(curPx, g2))
        );

        if (isGridPixel) {
          r = bgR; g = bgG; b = bgB;
          modified = true;
        } else if (a < 255) {
          const alpha = a / 255;
          r = Math.round(r * alpha + bgR * (1 - alpha));
          g = Math.round(g * alpha + bgG * (1 - alpha));
          b = Math.round(b * alpha + bgB * (1 - alpha));
          modified = true;
        }

        const outPos = rowBase + 1 + x * 3;
        outRaw[outPos] = r;
        outRaw[outPos + 1] = g;
        outRaw[outPos + 2] = b;
      }
      for (let x = w * 3 - 1; x >= 3; x--) {
        const p = rowBase + 1 + x;
        outRaw[p] = (outRaw[p]! - outRaw[p - 3]!) & 0xff;
      }
    }

    if (!modified && ct === 2) return buf;

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr.writeUInt8(8, 8);
    ihdr.writeUInt8(2, 9); // Solid opaque RGB PNG
    const compressed = zlib.deflateSync(outRaw, { level: 6 });

    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', compressed),
      makePngChunk('IEND', Buffer.alloc(0))
    ]);
  } catch {
    return buf;
  }
}

// 3. Configure Marked Markdown Compiler with Code Window & Mermaid Support
export function compileMarkdownToHtml(markdown: string, heroImageUrl?: string, articleTitle?: string): string {
  const renderer = new marked.Renderer();

  renderer.code = function({ text, lang }: { text: string; lang?: string }) {
    if (!text || !text.trim() || text.trim() === '[ ]' || text.trim() === '[]') {
      return ''; // NEVER EMIT EMPTY CODE BLOCKS
    }

    // Strip accidental nested markdown fences inside code blocks ONLY if the block itself is NOT markdown/text/plaintext/console
    let cleanText = text;
    if (!['markdown', 'md', 'text', 'plaintext', 'console'].includes((lang || '').toLowerCase())) {
      cleanText = cleanText
        .replace(/^`{3,}[a-zA-Z0-9_-]*\s*$/gm, '')
        .replace(/^\s*`{3,}\s*$/gm, '');
    }
    cleanText = cleanText.trim();

    if (!cleanText || cleanText === '[ ]' || cleanText === '[]') {
      return '';
    }

    const rawLang = (lang || '').trim().toLowerCase();

    const NON_MERMAID_LANGS = new Set([
      'xml', 'html', 'xhtml', 'svg', 'json', 'yaml', 'yml', 'bash', 'sh', 'zsh',
      'powershell', 'ps1', 'python', 'py', 'c', 'cpp', 'csharp', 'cs', 'sql',
      'javascript', 'js', 'typescript', 'ts', 'go', 'rust', 'diff', 'ini', 'toml',
      'css', 'scss', 'text', 'plaintext', 'kql', 'pseudocode', 'crypto',
      'markdown', 'md', 'http', 'graphql', 'ruby', 'rb', 'java', 'php',
      'c#', 'c++', 'bat', 'cmd', 'dockerfile', 'docker', 'nginx', 'apache',
      'regex', 'latex', 'tex', 'shell'
    ]);

    // Check if block is XML/HTML
    const isXmlHtml = /^\s*<(?:\?xml|[a-zA-Z0-9_\-:]+[\s>]|!DOCTYPE)/i.test(cleanText);

    // Check if block is an ASCII box diagram
    const hasAsciiBox = /^\s*\+[-=+]+\+\s*$/m.test(cleanText) && /^\s*\|/m.test(cleanText);
    let healedAscii = cleanText;
    if (hasAsciiBox) {
      healedAscii = healAsciiBoxDiagram(cleanText);
    }
    if (hasAsciiBox && healedAscii.startsWith('<div class="table-container">')) {
      return healedAscii;
    }
    const asciiHealedToMermaid = hasAsciiBox && healedAscii !== cleanText && Boolean(getFirstDiagramHeader(healedAscii));

    // Check if block is a Timeline diagram
    const hasTimeline = /^\s*Timeline\s*:\s*.+$/im.test(cleanText);
    let healedTimeline = cleanText;
    if (hasTimeline) {
      healedTimeline = healTimelineDiagram(cleanText);
    }
    const timelineHealedToMermaid = hasTimeline && healedTimeline !== cleanText && Boolean(getFirstDiagramHeader(healedTimeline));

    // Check if block is an ASCII flowchart chain with vertical connectors
    const hasFlowchartChains =
      /\[[^\]\n\r]+\]\s*[-=]+>\s*[^\[\n\r]+?\s*[-=]+>\s*\[/m.test(cleanText) ||
      (/^\s*\|\s*$/m.test(cleanText) && /^\s*[vV]\s*$/m.test(cleanText));
    let healedFlowchartChains = cleanText;
    if (hasFlowchartChains) {
      healedFlowchartChains = healAsciiFlowchartChains(cleanText);
    }
    const flowchartChainsHealedToMermaid = hasFlowchartChains && healedFlowchartChains !== cleanText && Boolean(getFirstDiagramHeader(healedFlowchartChains));

    // Check if block is an ASCII handshake / sequence ladder diagram
    const hasHandshake =
      /(?:[│|]\s*[-=─]+[>►]|[│|]\s*[<◄][-=─]+|[<◄][-=─]+[│|]|[-=─]+[>►][│|]|├──.+[►>]|[◄<]──.+[┤│]|[│|]\s*──\s*\d+\.|->\|)/m.test(cleanText) ||
      (/^\s*[│|]\s*$/m.test(cleanText) && /^\s*(?:[-=─]+[>►]|[<◄][-=─]+)\s+/m.test(cleanText));
    let healedHandshake = cleanText;
    if (hasHandshake) {
      healedHandshake = healAsciiHandshakeDiagram(cleanText);
    }
    const handshakeHealedToMermaid = hasHandshake && healedHandshake !== cleanText && Boolean(getFirstDiagramHeader(healedHandshake));

    // Strip HTML comments before detecting flowchart arrows so <!-- ... --> doesn't trigger Mermaid
    let textWithoutHtmlComments = cleanText;
    let prevComments = '';
    while (prevComments !== textWithoutHtmlComments) {
      prevComments = textWithoutHtmlComments;
      textWithoutHtmlComments = textWithoutHtmlComments.replace(/<!--[\s\S]*?--!?>/g, '');
    }
    // Also strip standalone or orphaned comment openers and closers
    textWithoutHtmlComments = textWithoutHtmlComments
      .replace(/^\s*<!--\s*$/gm, '')
      .replace(/^\s*--!?>\s*$/gm, '');

    // A real flowchart arrow connects nodes/tokens (e.g. A --> B, node["..."] --> node2, A ==> B, A -.-> B)
    // It must NEVER match a standalone --> comment terminator or disconnected tokens across different lines
    const hasFlowchartArrow = !hasAsciiBox &&
      /(?:\[[^\]\r\n]+\]|\([^\)\r\n]+\)|\{[^\}\r\n]+\}|\b[\w\-]+)\s*(?:-->|==>|-.->)\s*(?:\|[^|\r\n]+\|\s*)?(?:\[|\(|\{|\b[\w\-]+)/.test(textWithoutHtmlComments);

    // Auto-detect Mermaid sequence diagrams, flowcharts, graphs, and state diagrams
    const hasHeadings = /(?:^|\n)\s*#{1,6}\s+/.test(cleanText);
    const isHealedDiagram =
      asciiHealedToMermaid ||
      timelineHealedToMermaid ||
      flowchartChainsHealedToMermaid ||
      handshakeHealedToMermaid;

    const hasDiagramHeader =
      Boolean(getFirstDiagramHeader(cleanText)) ||
      isHealedDiagram;

    const hasCodeConstructs =
      /\b(import\s+[\w\.]+|from\s+[\w\.]+\s+import|def\s+[\w_]+\s*\(|libc\.|payload\s*=|print\(|#include\s*<|SELECT\s+[\w\*]+|function\s*\(|var\s+\w+\s*=|const\s+\w+\s*=|\$[a-zA-Z_]\w*|\b(?:Get|Set|New|Remove|Invoke|Start|Stop|Restart|Update|Add|Clear)-[A-Za-z]\w+)\b/i.test(cleanText);

    const isMermaid = !isXmlHtml && (
      (isHealedDiagram && !hasCodeConstructs) ||
      (!NON_MERMAID_LANGS.has(rawLang) && (rawLang === 'mermaid' ||
        (!hasCodeConstructs && !(hasHeadings && !hasDiagramHeader) && (
          rawLang === 'flowchart' ||
          rawLang === 'graph' ||
          hasDiagramHeader ||
          cleanText.includes('sequenceDiagram') ||
          /\b(autonumber|participant)\b/i.test(cleanText) ||
          /\bactor\s+[\w\-]+/i.test(cleanText) ||
          hasFlowchartArrow
        ))
      ))
    ) && !(hasAsciiBox && !asciiHealedToMermaid);

    if (isMermaid) {
      let mermaidCode = decodeHtmlEntities(
        asciiHealedToMermaid ? healedAscii :
        timelineHealedToMermaid ? healedTimeline :
        flowchartChainsHealedToMermaid ? healedFlowchartChains :
        handshakeHealedToMermaid ? healedHandshake :
        cleanText
      );

      // Strip stray markdown code fences inside Mermaid blocks (e.g. ```mermaid or ```)
      mermaidCode = mermaidCode
        .replace(/^`{3,}[a-zA-Z0-9_-]*\s*$/gm, '')
        .replace(/^\s*`{3,}\s*$/gm, '');

      // In case not caught prior (e.g. code fences marked with ```mermaid):
      mermaidCode = healTimelineDiagram(mermaidCode);
      mermaidCode = healAsciiFlowchartChains(mermaidCode);

      // Strip <b> and <i> tags from Mermaid labels to prevent literal tag rendering
      mermaidCode = mermaidCode
        .replace(/&lt;b&gt;(.*?)&lt;\/b&gt;/gi, '$1')
        .replace(/&lt;b>(.*?)&lt;\/b>/gi, '$1')
        .replace(/<b>(.*?)<\/b>/gi, '$1')
        .replace(/&lt;i&gt;(.*?)&lt;\/i&gt;/gi, '$1')
        .replace(/&lt;i>(.*?)&lt;\/i>/gi, '$1')
        .replace(/<i>(.*?)<\/i>/gi, '$1');

      // Deduplicate consecutive identical sequenceDiagram headers
      mermaidCode = mermaidCode.replace(/^(sequenceDiagram\s*\n)+sequenceDiagram/gim, 'sequenceDiagram');

      // If diagram swallowed markdown headings from an unclosed fence, truncate before heading
      const headingIdx = mermaidCode.search(/\n\s*##\s+/);
      if (headingIdx !== -1) {
        mermaidCode = mermaidCode.slice(0, headingIdx).trim();
      }
      // Normalize arrows, quotes, and escaped <br> tags
      mermaidCode = mermaidCode
        .replace(/&lt;--&gt;/g, '<-->')
        .replace(/&lt;-->/g, '<-->')
        .replace(/&lt;==&gt;/g, '<==>')
        .replace(/&lt;==>/g, '<==>')
        .replace(/--&gt;&gt;/g, '-->>')
        .replace(/-&gt;&gt;/g, '->>')
        .replace(/--&gt;/g, '-->')
        .replace(/-&gt;/g, '->')
        .replace(/==&gt;/g, '==>')
        .replace(/=&gt;/g, '=>')
        .replace(/&lt;(?=[-=\.])/g, '<')
        .replace(/([-=\.])&gt;/g, '$1>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;lt;br\/&amp;gt;/gi, '<br/>')
        .replace(/&amp;lt;br&amp;gt;/gi, '<br/>')
        .replace(/&amp;lt;br\/>/gi, '<br/>')
        .replace(/&amp;lt;br>/gi, '<br/>')
        .replace(/&lt;br\/&gt;/gi, '<br/>')
        .replace(/&lt;br&gt;/gi, '<br/>')
        .replace(/&lt;br\/>/gi, '<br/>')
        .replace(/&lt;br>/gi, '<br/>');

      // Fix unquoted participant labels with '&'
      mermaidCode = mermaidCode.replace(
        /^(participant\s+[\w\-]+\s+as\s+)([^"\n\r]+&[^"\n\r]+)$/gm,
        (_m, prefix, label) => `${prefix}"${label.trim()}"`
      );

      // Heal ASCII protocol ladder / handshake diagrams into sequenceDiagram
      mermaidCode = healAsciiHandshakeDiagram(mermaidCode);

      // Heal duplicate diagram headers (e.g. sequenceDiagram followed by flowchart TD or sequenceDiagram)
      const lines = mermaidCode.split('\n');
      let firstHeaderIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        const trimmed = (lines[i] || '').trim();
        if (!trimmed || trimmed.startsWith('%%')) continue;
        if (trimmed.toLowerCase().startsWith('sequencediagram')) {
          firstHeaderIdx = i;
        }
        break;
      }
      if (firstHeaderIdx !== -1) {
        for (let j = firstHeaderIdx + 1; j < lines.length; j++) {
          const trimmed = (lines[j] || '').trim();
          if (!trimmed || trimmed.startsWith('%%')) continue;
          if (getFirstDiagramHeader(trimmed)) {
            lines.splice(firstHeaderIdx, 1);
            mermaidCode = lines.join('\n');
          }
          break;
        }
      }

      // Heal bare bracket nodes without IDs in flowcharts/graphs
      mermaidCode = healBareBracketNodes(mermaidCode);

      // Heal unquoted subgraph titles containing special characters or parentheses:
      // e.g. subgraph TelemetrySubsystem [Appliance Operating System (Root)] -> ["Appliance Operating System (Root)"]
      mermaidCode = mermaidCode.replace(
        /^(\s*subgraph\s+[\w\-]+\s*\[)([^"\n\r\]]+)(\])/gm,
        (_m, prefix, label, suffix) => `${prefix}"${label.trim()}"${suffix}`
      );
      // e.g. subgraph Appliance Operating System (Root) -> subgraph "Appliance Operating System (Root)"
      mermaidCode = mermaidCode.replace(
        /^(\s*subgraph\s+)([^"\[\n\r]*[\(\)\{\}][^"\n\r]*)$/gm,
        (_m, prefix, title) => `${prefix}"${title.trim()}"`
      );

      // Heal unquoted flowchart node shapes containing parentheses, brackets, or nested tokens:
      // e.g. NodeId[Text (with parens)] -> NodeId["Text (with parens)"]
      mermaidCode = mermaidCode.replace(
        /\b([\w\-]+)\s*\[([^"\[\]\n\r]*[\(\)][^"\[\]\n\r]*)\]/g,
        (_m, id, label) => `${id}["${label.trim()}"]`
      );
      // e.g. NodeId{Decision (with parens)} -> NodeId{"Decision (with parens)"}
      mermaidCode = mermaidCode.replace(
        /\b([\w\-]+)\s*\{([^"\{\}\n\r]*[\(\)][^"\{\}\n\r]*)\}/g,
        (_m, id, label) => `${id}{"${label.trim()}"}`
      );
      // e.g. NodeId(Process [with brackets]) -> NodeId("Process [with brackets]")
      mermaidCode = mermaidCode.replace(
        /\b([\w\-]+)\s*\(([^"\(\)\n\r]*[\[\]][^"\(\)\n\r]*)\)/g,
        (_m, id, label) => `${id}("${label.trim()}")`
      );

      // Check if code already declares a valid diagram header
      const hasDiagramHeader = Boolean(getFirstDiagramHeader(mermaidCode));

      // Auto-prepend header ONLY if not already present
      if (!hasDiagramHeader) {
        if (/\b(participant|autonumber)\b/i.test(mermaidCode) || /\bactor\s+[\w\-]+/i.test(mermaidCode)) {
          mermaidCode = 'sequenceDiagram\n' + mermaidCode;
        } else if (mermaidCode.includes('-->') || mermaidCode.includes('---') || mermaidCode.includes('==>')) {
          mermaidCode = 'graph TD\n' + mermaidCode;
        }
      }

      // In sequence diagrams, replace literal semicolons in notes and message labels with Mermaid's escape code #59;
      // Because Mermaid's sequence diagram lexer treats ';' as a statement terminator even inside double quotes!
      const isSequence = getFirstDiagramHeader(mermaidCode) === 'sequencediagram';
      if (isSequence) {
        // Collapse multiline strings within double quotes across newlines (e.g. write("payload\n"))
        for (let i = 0; i < 5; i++) {
          const prev = mermaidCode;
          mermaidCode = mermaidCode.replace(/("[^"\n\r]*)\r?\n([^"\n\r]*")/g, '$1\\n$2');
          if (prev === mermaidCode) break;
        }

        mermaidCode = mermaidCode
          .split('\n')
          .map((line) => {
            const trimmed = line.trim();
            if (/^Note\s+/i.test(trimmed)) {
              const colonIdx = line.indexOf(':');
              if (colonIdx !== -1) {
                const prefix = line.slice(0, colonIdx + 1);
                const text = line.slice(colonIdx + 1).replace(/;/g, '#59;');
                return prefix + text;
              }
            }
            const arrowMatch = line.match(/^(\s*[\w\-]+(?:->>|-->>|->|-->|--x|->x|---\)|-\))[\w\-]+\s*:\s*)(.*)$/);
            if (arrowMatch && arrowMatch[1] !== undefined && arrowMatch[2] !== undefined) {
              return arrowMatch[1] + arrowMatch[2].replace(/;/g, '#59;');
            }
            return line;
          })
          .join('\n');
      }

      return `\n<div class="mermaid-diagram-wrap" data-mermaid-code="${escapeHtml(mermaidCode)}"><pre class="mermaid">${mermaidCode.replace(/</g, '&lt;')}</pre></div>\n`;
    }

    // Auto-detect programming language if missing
    let displayLang = rawLang;
    if (
      (displayLang === 'powershell' || displayLang === 'ps1' || displayLang === 'bash' || displayLang === 'sh') &&
      !hasCodeConstructs &&
      (/[│├┤┼►◄]/.test(cleanText) || /^\s*\+[-=+]+\+\s*$/m.test(cleanText) || /[|│]\s*[-=─]{2,}/.test(cleanText))
    ) {
      displayLang = 'plaintext';
    }
    if (!displayLang || displayLang === 'code' || displayLang === 'text') {
      if (
        /^\s*(?:PS\s+)?[A-Z]:\\[^>]*>/m.test(cleanText) ||
        /^\s*kd>\s+/m.test(cleanText) ||
        /^\s*\[[\*\+\-\!]\]/m.test(cleanText) ||
        /^\s*(?:appuser|root|[\w\-]+)@[\w\-]+:[~/\w\s\-\.]*[\$#]/m.test(cleanText) ||
        /Connection from .* received!/i.test(cleanText) ||
        /EXECUTING CODE BLOCK/i.test(cleanText) ||
        /\bexitcode:\s*\d+/i.test(cleanText)
      ) {
        displayLang = 'console';
      } else if (/(?:^|\n)\s*#{1,6}\s+/.test(cleanText) || cleanText.trim().startsWith('<!--')) {
        displayLang = 'markdown';
      } else if (isXmlHtml || cleanText.trim().startsWith('<')) {
        displayLang = 'xml';
      } else if (cleanText.includes('Get-AD') || cleanText.includes('param (') || cleanText.includes('Write-Host') || cleanText.includes('$PSVersionTable') || cleanText.includes('[CmdletBinding]')) {
        displayLang = 'powershell';
      } else if (cleanText.includes('def ') || cleanText.includes('import ') || cleanText.includes('from collections')) {
        displayLang = 'python';
      } else if (cleanText.includes('SELECT ') || cleanText.includes('CREATE TABLE') || cleanText.includes('ALTER TABLE') || cleanText.includes('DO $$') || cleanText.includes('SET LOCAL')) {
        displayLang = 'sql';
      } else if (cleanText.includes('SigninLogs') || cleanText.includes('| where') || cleanText.includes('DeviceProcessEvents') || cleanText.includes('| summarize') || cleanText.includes('| project') || cleanText.includes('| extend')) {
        displayLang = 'kql';
      } else if (cleanText.includes('base64url(') || cleanText.includes('HMAC-SHA256(') || cleanText.includes('AES-GCM') || cleanText.includes('RSA-OAEP')) {
        displayLang = 'pseudocode';
      } else if (cleanText.includes('title:') || cleanText.includes('logsource:') || cleanText.includes('detection:')) {
        displayLang = 'yaml';
      } else if (cleanText.includes('curl ') || cleanText.includes('chmod ') || cleanText.includes('sudo ') || cleanText.includes('#!/bin') || cleanText.includes('nc -lvnp')) {
        displayLang = 'bash';
      } else {
        displayLang = 'plaintext';
      }
    }

    // Authentic GitHub / Medium Code Block with terminal header bar and accessible copy button
    return `\n<div class="code-block-wrap">
  <div class="code-block-header">
    <span class="code-block-lang">${escapeHtml(displayLang.toUpperCase())}</span>
    <button type="button" class="code-copy-btn" aria-label="Copy code to clipboard">
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg><span>Copy</span>
    </button>
  </div>
  <pre><code class="language-${displayLang}">${escapeHtml(cleanText)}</code></pre>
</div>\n`;
  };

  renderer.heading = function({ text, depth, tokens }: { text: string; depth: number; tokens?: any[] }) {
    const renderedText =
      tokens && (this as any)?.parser?.parseInline
        ? (this as any).parser.parseInline(tokens)
        : text.replace(/`([^`]+)`/g, '<code>$1</code>');
    if (depth === 2 || depth === 3) {
      let plainText = renderedText;
      let prevText = '';
      do {
        prevText = plainText;
        plainText = plainText.replace(/<[^>]+>/g, '');
      } while (plainText !== prevText);
      plainText = plainText.replace(/`/g, '').trim();
      const id = slugify(plainText);
      return `<h${depth} id="${id}">${renderedText}<a href="#${id}" class="heading-anchor" aria-label="Direct link to ${escapeHtml(plainText)}">#</a></h${depth}>\n`;
    }
    return `<h${depth}>${renderedText}</h${depth}>\n`;
  };

  // Strip manual bylines if present in markdown
  let cleanedMarkdown = markdown
    .replace(/^Author:.*$/gim, '')
    .replace(/^Publication:.*$/gim, '')
    .replace(/^Date:.*$/gim, '')
    .replace(/^ORCID:.*$/gim, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Heal accidental inline triple backticks in prose lines (e.g. "appears within triple backticks (` ```python ... ``` `).")
  // Lines that do not start with a code fence must never contain unescaped triple backticks that cause phase inversion
  cleanedMarkdown = cleanedMarkdown.split('\n').map((line) => {
    if (!/^\s*`{3,}/.test(line)) {
      return line.replace(/`{3,}/g, '&#96;&#96;&#96;');
    }
    return line;
  }).join('\n');

  // 1. Convert Google Docs code block delimiters (\uEC03 / &#60419; and \uEC02 / &#60418;) into standard markdown code fences
  cleanedMarkdown = cleanedMarkdown.replace(/(?:[\uEC03]|&#60419;)([\s\S]*?)(?:[\uEC02]|&#60418;)/g, (_m, rawCode) => {
    let cleanCode = decodeHtmlEntities(rawCode.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?[^>]+>/g, '')).trim();
    let lang = 'plaintext';
    if (cleanCode.startsWith('flowchart') || cleanCode.startsWith('sequenceDiagram') || cleanCode.startsWith('graph')) {
      lang = 'mermaid';
    } else if (cleanCode.startsWith('{') || cleanCode.startsWith('[')) {
      lang = 'json';
    } else if (cleanCode.startsWith('title:') || cleanCode.startsWith('logsource:') || cleanCode.includes('detection:')) {
      lang = 'yaml';
    } else if (cleanCode.includes('<!-- Sysmon') || cleanCode.startsWith('<Sysmon') || cleanCode.startsWith('<Configuration')) {
      lang = 'xml';
    } else if (cleanCode.includes('Get-') || cleanCode.includes('Set-') || cleanCode.includes('$') || cleanCode.includes('[CmdletBinding')) {
      lang = 'powershell';
    } else if (cleanCode.includes('sysctl') || cleanCode.includes('curl ') || cleanCode.includes('aws ') || cleanCode.includes('docker ') || cleanCode.includes('chmod ') || cleanCode.includes('nc ')) {
      lang = 'bash';
    } else if (cleanCode.includes('def ') || cleanCode.includes('import ') || cleanCode.includes('print(')) {
      lang = 'python';
    }
    return `\n\n\`\`\`${lang}\n${cleanCode}\n\`\`\`\n\n`;
  });

  // 2. Purge completely empty code blocks (e.g. ```\n``` or ```powershell\n```)
  cleanedMarkdown = cleanedMarkdown.replace(/(?:^|\n)```[a-z0-9_-]*[ \t]*(?:\r?\n)[ \t]*```[ \t]*(?=\r?\n|$)/gi, '');

  // 3. Fix glued code fences (Google Docs / AppScript export artifacts) before splitting by fences
  // A. Opening fence glued to preceding text or punctuation (e.g. plan.```mermaid or view:```sql or word```c)
  cleanedMarkdown = cleanedMarkdown.replace(/([^\n])\s*```+([a-zA-Z0-9_-]*)/g, '$1\n\n```$2');

  // B. Opening fence where language tag and first line of code are on the same line (e.g. ```mermaid flowchart TD or ```sql SELECT)
  cleanedMarkdown = cleanedMarkdown.replace(/```+([a-zA-Z0-9_-]+)[ \t]+([^\n\r]+)/g, '```$1\n$2');

  // C. Closing fence where preceding code line is glued on the same line (e.g. COMMIT;``` or UserFunc```)
  cleanedMarkdown = cleanedMarkdown.replace(/([^\n`\s])\s*```+(\s*)$/gm, '$1\n```$2');

  // D. Closing fence glued to subsequent prose, headings, or rules (e.g. ```PostgreSQL addresses or ```--- or ```##)
  cleanedMarkdown = cleanedMarkdown.replace(/```+([ \t]*[A-Z#\-\*][^\n\r`]+)/g, '```\n\n$1');
  cleanedMarkdown = cleanedMarkdown.replace(/```+([ \t]*[a-z]+[ \t]+[^\n\r`]+)/g, '```\n\n$1');

  // Convert any raw HTML <pre><code class="..."> blocks into standard markdown code fences
  cleanedMarkdown = cleanedMarkdown.replace(/<pre[^>]*>\s*<code(?:\s+class=["'](?:language-)?([a-zA-Z0-9_-]+)["'])?[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, lang, code) => {
    const inner = decodeHtmlEntities(code.trim())
      .replace(/^\s*`{3,}[a-zA-Z0-9_-]*\s*$/gm, '')
      .trim();
    return `\n\`\`\`${lang || 'plaintext'}\n${inner}\n\`\`\`\n`;
  });

  // Convert any raw HTML <pre class="mermaid"> blocks into standard ```mermaid fences
  cleanedMarkdown = cleanedMarkdown.replace(/(?:<div[^>]*class=["'][^"']*mermaid-diagram-wrap[^"']*["'][^>]*>\s*)?<pre[^>]*class=["'][^"']*mermaid[^"']*["'][^>]*>([\s\S]*?)<\/pre>(?:\s*<\/div>)?/gi, (_m, code) => {
    const inner = decodeHtmlEntities(code.trim())
      .replace(/^\s*`{3,}[a-zA-Z0-9_-]*\s*$/gm, '')
      .trim();
    return `\n\`\`\`mermaid\n${inner}\n\`\`\`\n`;
  });

  // 4. Upgrade nested code fences (e.g. outer ```markdown or ```text enclosing inner triple backticks) to 4 backticks
  cleanedMarkdown = upgradeNestedCodeFences(cleanedMarkdown);

  // 5. Clean prose-only quirks (backslash escapes, task-list checkboxes, tables, inline code spacing)
  cleanedMarkdown = transformOutsideCodeFences(cleanedMarkdown, (prose) => {
    let out = balanceMarkdownTableDelimiters(prose);
    out = out
      .replace(/\(\s+`([^`]+)`\s+\)/g, '(`$1`)')
      .replace(/\(\s+`([^`]+)`/g, '(`$1`')
      .replace(/`([^`]+)`\s+\)/g, '`$1`)')
      .replace(/`([^`]+)`\s+([:.,;!?])/g, '`$1`$2')
      .replace(/\)\s+([:.,;!?])/g, ')$1');
    return out
      .replace(/\\([*_`~[\]()#+\-.!])/g, '$1') // Unescape markdown backslashes in prose only
      .replace(/^(\s*[-*+]\s+)\[[ xX]\]\s+/gm, '$1') // Strip task list checkboxes so they don't render double bullets
      .replace(/(\w)'''(\w)/g, "$1'$2")
      .replace(/(\w)'''/g, "$1'")
      .replace(/([^\n])\n(\s*\|[^\n]+\|\n\s*\|[\s:\-|]+\|)/g, '$1\n\n$2')
      .replace(/(\|[^\n]+\|)\n([^\n|# -<])/g, '$1\n\n$2');
  });

  // 6. Intelligent Auto-Fencer & Formatter for Google Docs plain-text exports (groups commands, elevates section titles, handles alerts)
  cleanedMarkdown = transformOutsideCodeFences(cleanedMarkdown, (prose) => {
    let out = prose;

    // Auto-fence Sigma detection rules outside code blocks
    out = out.replace(/(?:^|\n)(title:\s+[^\n]+\nid:\s+[a-f0-9-]{36}[\s\S]*?\nlevel:\s*(?:critical|high|medium|low)\b[^\n]*)/gi, (_m, sigma) => {
      return `\n\n\`\`\`yaml\n${sigma.trim()}\n\`\`\`\n\n`;
    });

    // Auto-convert Google Docs tab-separated plain-text tables into Markdown tables
    out = out.replace(/(?:^|\n)([^\t\n]+(?:\t[^\t\n]+){2,}(?:\r?\n[^\t\n]+(?:\t[^\t\n]+){2,})+)/g, (match) => {
      const rows = match.trim().split(/\r?\n/).map(r => r.split('\t').map(c => c.trim()));
      const firstRow = rows[0];
      if (rows.length < 2 || !firstRow) return match;
      const colCount = firstRow.length;
      if (!rows.every(r => r.length === colCount)) return match;
      const header = '| ' + firstRow.join(' | ') + ' |';
      const delim = '| ' + firstRow.map(() => '---').join(' | ') + ' |';
      const body = rows.slice(1).map(r => '| ' + r.join(' | ') + ' |').join('\n');
      return `\n\n${header}\n${delim}\n${body}\n\n`;
    });

    // A. Mermaid sequence diagrams & flowcharts outside fences
    out = out.replace(/(?:^|\n)\s*((?:flowchart|graph|sequenceDiagram)\s+(?:TD|LR|BT|RL)[\s\S]*?)(?=\n\s*(?:Tier \d|Phase \d|Step \d|Strategy \d|Overview|Defensive|Exploit|Hardening|Attack Path|Actionable|Production|Blue Team|Fast Cyber|Executive Takeaway|Authoritative References|##|###|$))/gi, (_m, diag) => {
      return `\n\n\`\`\`mermaid\n${diag.trim()}\n\`\`\`\n\n`;
    });

    // B. Group sequences of shell / PowerShell / Python commands and comments into code fences
    const lines = out.split('\n');
    const newLines: string[] = [];
    let inCodeSeq = false;
    let codeSeqLang = 'powershell';
    let codeSeqLines: string[] = [];

    const isCodeLine = (line: string): { isCode: boolean; lang: string } => {
      const trimmed = line.trim();
      if (!trimmed) return { isCode: inCodeSeq, lang: codeSeqLang };
      if (/^(?:Get-|Set-|Stop-|Start-|New-|Remove-|Enable-|Disable-|Import-|Export-|Restart-|Update-|Invoke-|secedit|gpupdate|\$infContent|\$updatedContent|\$inf\b|\$proc\b|Where-Object|Select-Object|ForEach-Object|Add-Type|\[CmdletBinding)/i.test(trimmed)) {
        return { isCode: true, lang: 'powershell' };
      }
      if (/^(?:aws\s+|vol\.py|sysctl|curl|nc\s+-|chmod|sudo|systemctl|journalctl|echo\s+|iptables|grep|sed|awk|cat\s+|mkdir|rm\s+|export\s+[A-Z_]+=|docker\s+|kubectl\s+|falco\s+|sha256sum\s+|vault\s+|step-security|gh\s+|git\s+)/i.test(trimmed)) {
        return { isCode: true, lang: 'bash' };
      }
      if (/^-[a-zA-Z0-9_\-]+\s+/i.test(trimmed) && inCodeSeq) {
        return { isCode: true, lang: codeSeqLang };
      }
      if (/^#\s+/i.test(trimmed) && inCodeSeq) {
        return { isCode: true, lang: codeSeqLang };
      }
      if (/^(?:if\s*\(\$|else\s*\{|\}|\"[a-zA-Z0-9_\-]+ = \*S-1)/.test(trimmed) && inCodeSeq) {
        return { isCode: true, lang: 'powershell' };
      }
      return { isCode: false, lang: 'plaintext' };
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const check = isCodeLine(line);
      if (check.isCode) {
        if (!inCodeSeq) {
          inCodeSeq = true;
          codeSeqLang = check.lang;
          codeSeqLines = [line];
        } else {
          codeSeqLines.push(line);
        }
      } else {
        if (inCodeSeq) {
          const joinedCode = codeSeqLines.join('\n').trim();
          if (joinedCode) {
            newLines.push(`\`\`\`${codeSeqLang}\n${joinedCode}\n\`\`\``);
          }
          inCodeSeq = false;
          codeSeqLines = [];
        }
        newLines.push(line);
      }
    }
    if (inCodeSeq) {
      const joinedCode = codeSeqLines.join('\n').trim();
      if (joinedCode) {
        newLines.push(`\`\`\`${codeSeqLang}\n${joinedCode}\n\`\`\``);
      }
    }

    out = newLines.join('\n');

    // C. Elevate Section Headings
    // Major Headings (H2)
    out = out.replace(
      /^(?:<p>)?\s*(Overview & (?:Defensive Context|Threat Landscape)[^\n<]*)/gim,
      '\n\n## $1\n\n'
    );
    out = out.replace(
      /^(?:<p>)?\s*((?:Defensive Architecture & Hardening Strategy|Vulnerability & Attack Root-Cause Analysis|Exploit Architecture|Hardening Architecture|Defensive Architecture Flowchart|Attack Path Step-by-Step[^\n<]*|Defensive Implementation Runbook[^\n<]*|Step-by-Step Weaponization[^\n<]*|Actionable Detection (?:Artifacts|Rule)[^\n<]*|Production Detection (?:Artifacts|Rule)[^\n<]*|Blue Team Telemetry & Detection Engineering[^\n<]*|Incident Response Runbook[^\n<]*|Forensic Analysis Runbook[^\n<]*|Architecture Hardening:[^\n<]*|Fast Cyber Defense (?:Morning|Evening) Takeaways[^\n<]*|Executive Takeaway Table[^\n<]*|Authoritative References[^\n<]*))/gim,
      '\n\n## $1\n\n'
    );
    out = out.replace(
      /^(?:<p>)?\s*(Tier \d+:[^\n<]*)/gim,
      '\n\n## $1\n\n'
    );

    // Subheadings (H3) - Strictly capped to concise titles (< 90 chars)
    out = out.replace(
      /^(?:<p>)?\s*((?:Phase \d+:|Step \d+:|Strategy \d+:|Dual Role Architecture:|The Link-Local|The Linux|The PAN-OS|The Flowise|The BuildKit|The Windows|The Process|Enabling |Restricting |Deploying |Hardening |Configuring |Auditing and Removing |Security Template Configuration Script|Forensic Indicators Confirmed:|Production Sigma Rule:|Falco Runtime Security Rule:|Sysmon Hardening Configuration)[^\n<]{0,90})$/gim,
      (match, titleText) => {
        const t = titleText.trim();
        if (/^##\s+/i.test(t)) return match;
        if (t.endsWith('.') && t.length > 50) return match;
        return `\n\n### ${t}\n\n`;
      }
    );

    // D. Demote ANY remaining raw '# ' headings outside code blocks to '### ' (prevents spurious <h1>)
    out = out.replace(/^# (?!#)/gm, '### ');

    // E. Callout alerts
    out = out.replace(
      /^(?:<p>)?\s*(\[!WARNING\]|\bWARNING:)\s*([^\n<]+)/gim,
      '\n\n> [!WARNING]\n> $2\n\n'
    );
    out = out.replace(
      /^(?:<p>)?\s*(\[!NOTE\]|\bNOTE:)\s*([^\n<]+)/gim,
      '\n\n> [!NOTE]\n> $2\n\n'
    );
    out = out.replace(
      /^(?:<p>)?\s*(\[!TIP\]|\bTIP:)\s*([^\n<]+)/gim,
      '\n\n> [!TIP]\n> $2\n\n'
    );
    out = out.replace(
      /^(?:<p>)?\s*(\[!IMPORTANT\]|\bIMPORTANT:)\s*([^\n<]+)/gim,
      '\n\n> [!IMPORTANT]\n> $2\n\n'
    );

    return out;
  });

  // 6. Safely merge consecutive code blocks of identical language separated only by whitespace
  for (let i = 0; i < 10; i++) {
    const before = cleanedMarkdown;
    cleanedMarkdown = cleanedMarkdown.replace(/```([a-z0-9_-]+)\n([\s\S]*?)\n```[ \t]*\n+[ \t]*```\1\n/gi, (match, lang, code) => {
      return '```' + lang + '\n' + code + '\n';
    });
    if (before === cleanedMarkdown) break;
  }

  // Disable 4-space indented code blocks in marked to prevent random code fragmentation
  marked.use({
    tokenizer: {
      code(src: string) {
        return undefined as any;
      }
    }
  });

  let htmlBody = marked.parse(cleanedMarkdown, { renderer, gfm: true }) as string;

  // Insert <!--more--> jump break after the first paragraph to prevent Blogger page weight cut-off
  if (!htmlBody.includes('<!--more-->')) {
    const firstPIndex = htmlBody.indexOf('</p>');
    if (firstPIndex !== -1) {
      htmlBody = htmlBody.slice(0, firstPIndex + 4) + '\n<!--more-->\n' + htmlBody.slice(firstPIndex + 4);
    }
  }

  // Strip any residual task-list checkbox inputs so list items never show double bullets
  htmlBody = htmlBody.replace(/<input[^>]*type=["']checkbox["'][^>]*>\s*/gi, '');

  // Wrap all Markdown tables in responsive scrolling container (eliminates [object Object] bug)
  htmlBody = htmlBody.replace(/<table(?:\s[^>]*)?>[\s\S]*?<\/table>/gi, (match) => {
    return `\n<div class="table-container">\n${match}\n</div>\n`;
  });

  // Rescue any unrendered markdown tables trapped in <p>...</p> tags
  htmlBody = healUnrenderedTableInHtml(htmlBody);

  // Transform GitHub alert callouts (> [!WARNING], > [!IMPORTANT], etc.) into styled callout cards
  htmlBody = transformCalloutAlerts(htmlBody);

  // Clean typographic spaces around inline code tags
  htmlBody = htmlBody
    .replace(/\(\s*<code>(.*?)<\/code>\s*\)/g, '(<code>$1</code>)')
    .replace(/<code>(.*?)<\/code>\s+([:.,;!?])/g, '<code>$1</code>$2')
    .replace(/\)\s+([:.,;!?])/g, ')$1');

  // Escape unescaped C/C++ header includes inside code blocks
  htmlBody = htmlBody.replace(/#include\s*<([^>\r\n]+)>/g, '#include &lt;$1&gt;');

  // Upgrade any bare <pre><code class="language-..."> blocks that bypassed fenced parsing into .code-block-wrap
  htmlBody = htmlBody.replace(
    /(?<!<\/div>\s*)<pre><code(?:\s+class=["'](?:language-)?([a-zA-Z0-9_-]+)["'])?>([\s\S]*?)<\/code><\/pre>/gi,
    (_m, lang, codeContent) => {
      const displayLang = (lang || 'plaintext').trim().toLowerCase();
      return `\n<div class="code-block-wrap">
  <div class="code-block-header">
    <span class="code-block-lang">${escapeHtml(displayLang.toUpperCase())}</span>
    <button type="button" class="code-copy-btn" aria-label="Copy code to clipboard">
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg><span>Copy</span>
    </button>
  </div>
  <pre><code class="language-${displayLang}">${codeContent.trim()}</code></pre>
</div>\n`;
    }
  );

  // Defensively flatten any accidental double-wrapped code blocks
  for (let i = 0; i < 5; i++) {
    const prev = htmlBody;
    htmlBody = htmlBody.replace(
      /<div class="code-block-wrap">\s*<div class="code-block-header">[\s\S]*?<\/div>\s*(<div class="code-block-wrap">[\s\S]*?<\/div>)\s*<\/div>/gi,
      '$1'
    );
    if (prev === htmlBody) break;
  }

  // Compact excessive whitespace inside <pre><code> blocks (preserve standard blank lines, cap 3+ consecutive newlines)
  htmlBody = htmlBody.replace(/<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi, (match) => {
    return match.replace(/\n{3,}/g, '\n\n');
  });

  // Tag reference lists for clean compact spacing
  htmlBody = htmlBody.replace(/(<h[23][^>]*>(?:Authoritative\s+)?(?:Technical\s+)?References<\/h[23]>\s*)<ul([^>]*)>/gi, '$1<ul class="references-list"$2>');

  // Prepend scoped style block for authentic GitHub/Medium Markdown code blocks, tables, and diagrams
  const scopedStyles = `<style>
  /* Clean Code Block Window */
  .code-block-wrap {
    margin: 24px 0 !important;
    border: 1px solid #d0d7de !important;
    border-radius: 8px !important;
    overflow: hidden !important;
    background-color: #f6f8fa !important;
  }
  .code-block-header {
    display: flex !important;
    align-items: center !important;
    justify-content: space-between !important;
    padding: 8px 14px !important;
    background-color: #eef2f6 !important;
    border-bottom: 1px solid #d0d7de !important;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace !important;
    font-size: 0.75rem !important;
    font-weight: 600 !important;
    color: #57606a !important;
  }
  .code-block-header .code-copy-btn {
    display: inline-flex !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 3px 10px !important;
    font-size: 0.75rem !important;
    font-weight: 600 !important;
    border-radius: 6px !important;
    border: 1px solid #d0d7de !important;
    background: #ffffff !important;
    color: #24292f !important;
    cursor: pointer !important;
    transition: all 0.15s ease !important;
  }
  .code-block-header .code-copy-btn:hover {
    background-color: #f3f4f6 !important;
    border-color: #1f6feb !important;
    color: #1f6feb !important;
  }
  .code-block-header .code-copy-btn.copied {
    color: #1a7f37 !important;
    border-color: #1a7f37 !important;
  }
  .post-body pre {
    background-color: #f6f8fa !important;
    border: 1px solid #d0d7de !important;
    padding: 18px !important;
    border-radius: 6px !important;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace !important;
    font-size: 0.875rem !important;
    line-height: 1.65 !important;
    color: #1f2328 !important;
    margin: 20px 0 !important;
    overflow-x: auto !important;
  }
  .post-body .code-block-wrap pre,
  .code-block-wrap pre {
    margin: 0 !important;
    border: none !important;
    border-radius: 0 !important;
    padding: 18px !important;
    background: transparent !important;
    box-shadow: none !important;
    color: #1f2328 !important;
    overflow-x: auto !important;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace !important;
    font-size: 0.875rem !important;
    line-height: 1.65 !important;
  }
  .post-body .code-block-wrap pre::-webkit-scrollbar,
  .code-block-wrap pre::-webkit-scrollbar {
    height: 6px !important;
  }
  .post-body .code-block-wrap pre::-webkit-scrollbar-track,
  .code-block-wrap pre::-webkit-scrollbar-track {
    background: rgba(0, 0, 0, 0.05) !important;
    border-radius: 4px !important;
  }
  .post-body .code-block-wrap pre::-webkit-scrollbar-thumb,
  .code-block-wrap pre::-webkit-scrollbar-thumb {
    background: rgba(0, 0, 0, 0.25) !important;
    border-radius: 4px !important;
  }
  .post-body .code-block-wrap pre::-webkit-scrollbar-thumb:hover,
  .code-block-wrap pre::-webkit-scrollbar-thumb:hover {
    background: rgba(0, 0, 0, 0.4) !important;
  }
  .post-body li:has(> input[type='checkbox']) {
    list-style: none !important;
  }
  .post-body pre code,
  [data-theme='dark'] .post-body pre code,
  html[data-theme='dark'] .post-body pre code,
  :root:not([data-theme='light']) .post-body pre code {
    background: transparent !important;
    color: inherit !important;
    padding: 0 !important;
    font-size: inherit !important;
    border: none !important;
    box-shadow: none !important;
    display: block !important;
  }
  .post-body code {
    background-color: rgba(175, 184, 193, 0.2) !important;
    padding: 0.2em 0.4em !important;
    border-radius: 6px !important;
    font-size: 0.85em !important;
    color: #1f2328 !important;
  }
  .heading-anchor {
    display: inline-block !important;
    color: #57606a !important;
    text-decoration: none !important;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace !important;
    font-weight: 500 !important;
    font-size: 0.85em !important;
    margin-left: 0.35em !important;
    margin-right: 0 !important;
    opacity: 0 !important;
    transition: opacity 0.15s ease, color 0.15s ease !important;
  }
  h2:hover .heading-anchor, h3:hover .heading-anchor {
    opacity: 0.6 !important;
  }
  .heading-anchor:hover, h2 .heading-anchor:hover, h3 .heading-anchor:hover {
    opacity: 1 !important;
    color: #1f6feb !important;
  }
  .mermaid-diagram-wrap {
    background: #ffffff !important;
    border: 1px solid #d0d7de !important;
    padding: 20px !important;
    border-radius: 8px !important;
    margin: 24px 0 !important;
    text-align: center !important;
    overflow-x: auto !important;
    box-shadow: 0 1px 3px rgba(0,0,0,0.05) !important;
    position: relative !important;
  }
  .mermaid-diagram-wrap svg {
    transition: transform 0.2s cubic-bezier(0.2, 0, 0, 1) !important;
    transform-origin: top center !important;
  }
  .mermaid-modern-toolbar {
    position: absolute !important;
    top: 10px !important;
    right: 12px !important;
    z-index: 10 !important;
    display: inline-flex !important;
    align-items: center !important;
    gap: 1px !important;
    padding: 3px 6px !important;
    border-radius: 9999px !important;
    background: transparent !important;
    border: 1px solid rgba(0, 0, 0, 0.12) !important;
    box-shadow: none !important;
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
    transition: all 0.2s ease !important;
  }
  .mermaid-modern-toolbar:hover {
    background: rgba(255, 255, 255, 0.85) !important;
    backdrop-filter: blur(8px) !important;
    -webkit-backdrop-filter: blur(8px) !important;
    border-color: rgba(0, 0, 0, 0.18) !important;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06) !important;
  }
  .mermaid-modern-toolbar .mm-btn {
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
    width: 22px !important;
    height: 22px !important;
    padding: 0 !important;
    border-radius: 50% !important;
    border: none !important;
    background: transparent !important;
    color: #57606a !important;
    cursor: pointer !important;
    transition: all 0.15s ease !important;
  }
  .mermaid-modern-toolbar .mm-btn:hover:not(:disabled) {
    background-color: rgba(0, 0, 0, 0.06) !important;
    color: #1f6feb !important;
  }
  .mermaid-modern-toolbar .mm-btn:disabled {
    opacity: 0.35 !important;
    cursor: default !important;
  }
  .mermaid-modern-toolbar .mm-level {
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
    padding: 0 4px !important;
    height: 20px !important;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace !important;
    font-size: 0.65rem !important;
    font-weight: 600 !important;
    border: none !important;
    background: transparent !important;
    color: #57606a !important;
    cursor: pointer !important;
    user-select: none !important;
    letter-spacing: -0.02em !important;
  }
  .mermaid-modern-toolbar .mm-level:hover {
    color: #1f6feb !important;
  }
  .mermaid-modern-toolbar .mm-sep {
    display: inline-block !important;
    width: 1px !important;
    height: 12px !important;
    background: rgba(0, 0, 0, 0.1) !important;
    margin: 0 2px !important;
  }
  .mermaid-diagram-wrap pre.mermaid {
    background: transparent !important;
    border: none !important;
    padding: 0 !important;
    margin: 0 !important;
    color: #1f2328 !important;
    overflow: visible !important;
  }
  .table-container {
    overflow-x: auto !important;
    margin: 20px 0 !important;
    border: 1px solid #d0d7de !important;
    border-radius: 8px !important;
  }
  .table-container table { width: 100% !important; border-collapse: collapse !important; font-size: 0.9em !important; }
  .table-container thead { background: #f6f8fa !important; border-bottom: 2px solid #d0d7de !important; }
  .table-container th { padding: 8px 14px !important; font-weight: 600 !important; color: #1f2328 !important; border-bottom: 2px solid #d0d7de !important; text-align: left !important; }
  .table-container td { padding: 8px 14px !important; border-bottom: 1px solid #d0d7de !important; color: #1f2328 !important; }
  .table-container tr:nth-child(even) td { background: #fbfcfd !important; }

  /* Accessible Callout Alert Cards (GitHub / Starlight Styled) */
  .callout-card {
    margin: 24px 0 !important;
    border-radius: 8px !important;
    border: 1px solid #d0d7de !important;
    border-left: 4px solid #1f6feb !important;
    background-color: #f6f8fa !important;
    overflow: hidden !important;
  }
  .callout-header {
    display: flex !important;
    align-items: center !important;
    gap: 8px !important;
    padding: 10px 16px 6px 16px !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;
    font-weight: 600 !important;
    font-size: 0.9rem !important;
  }
  .callout-icon {
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
  }
  .callout-body {
    padding: 0 16px 12px 16px !important;
    font-size: 0.95rem !important;
    line-height: 1.6 !important;
    color: #1f2328 !important;
  }
  .callout-body p {
    margin: 6px 0 !important;
  }
  .callout-body p:first-child { margin-top: 0 !important; }
  .callout-body p:last-child { margin-bottom: 0 !important; }

  .callout-warning {
    border-left-color: #9a6700 !important;
    background-color: #fff8c5 !important;
    border-color: rgba(212, 167, 44, 0.4) !important;
  }
  .callout-warning .callout-header { color: #9a6700 !important; }

  .callout-important {
    border-left-color: #8250df !important;
    background-color: #fbefff !important;
    border-color: rgba(194, 151, 230, 0.4) !important;
  }
  .callout-important .callout-header { color: #8250df !important; }

  .callout-note {
    border-left-color: #0969da !important;
    background-color: #ddf4ff !important;
    border-color: rgba(84, 174, 255, 0.4) !important;
  }
  .callout-note .callout-header { color: #0969da !important; }

  .callout-caution {
    border-left-color: #cf222e !important;
    background-color: #ffebe9 !important;
    border-color: rgba(255, 129, 130, 0.4) !important;
  }
  .callout-caution .callout-header { color: #cf222e !important; }

  .callout-tip {
    border-left-color: #1a7f37 !important;
    background-color: #dafbe1 !important;
    border-color: rgba(74, 194, 107, 0.4) !important;
  }
  .callout-tip .callout-header { color: #1a7f37 !important; }

  /* Prism Syntax Highlighting Tokens (Light Mode) */
  .token.comment, .token.prolog, .token.doctype, .token.cdata {
    color: #6e7781 !important;
    font-style: italic !important;
    background: transparent !important;
    border: none !important;
    border-radius: 0 !important;
    padding: 0 !important;
    margin: 0 !important;
    box-shadow: none !important;
    display: inline !important;
  }
  .token.punctuation { color: #24292f !important; }
  .token.property, .token.tag, .token.boolean, .token.number, .token.constant, .token.symbol, .token.deleted { color: #0550ae !important; }
  .token.selector, .token.attr-name, .token.string, .token.char, .token.builtin, .token.inserted { color: #0a3069 !important; }
  .token.operator, .token.entity, .token.url { color: #cf222e !important; }
  .token.atrule, .token.attr-value, .token.keyword { color: #cf222e !important; font-weight: 600 !important; }
  .token.function, .token.class-name { color: #8250df !important; font-weight: 600 !important; }
  .token.regex, .token.important, .token.variable { color: #953800 !important; }

  /* Dark mode overrides (attribute or OS) */
  [data-theme='dark'] .code-block-wrap, html[data-theme='dark'] .code-block-wrap {
    border-color: #30363d !important;
    background-color: #0d1117 !important;
  }
  [data-theme='dark'] .code-block-header, html[data-theme='dark'] .code-block-header {
    background-color: #161b22 !important;
    border-bottom-color: #30363d !important;
    color: #8b949e !important;
  }
  [data-theme='dark'] .code-block-header .code-copy-btn, html[data-theme='dark'] .code-block-header .code-copy-btn {
    background-color: #21262d !important;
    border-color: #30363d !important;
    color: #c9d1d9 !important;
  }
  [data-theme='dark'] .code-block-header .code-copy-btn:hover, html[data-theme='dark'] .code-block-header .code-copy-btn:hover {
    background-color: #30363d !important;
    border-color: #58a6ff !important;
    color: #58a6ff !important;
  }
  [data-theme='dark'] .post-body pre, html[data-theme='dark'] .post-body pre {
    background-color: #161b22 !important;
    border-color: #30363d !important;
    color: #e6edf3 !important;
  }
  [data-theme='dark'] .post-body .code-block-wrap pre,
  html[data-theme='dark'] .post-body .code-block-wrap pre,
  [data-theme='dark'] .code-block-wrap pre,
  html[data-theme='dark'] .code-block-wrap pre {
    margin: 0 !important;
    border: none !important;
    border-radius: 0 !important;
    background: transparent !important;
    box-shadow: none !important;
    color: #e6edf3 !important;
  }
  [data-theme='dark'] .post-body code, html[data-theme='dark'] .post-body code {
    background-color: rgba(110, 118, 129, 0.4) !important;
    color: #e6edf3 !important;
  }
  [data-theme='dark'] .post-body pre code, html[data-theme='dark'] .post-body pre code {
    background: transparent !important;
    color: inherit !important;
    padding: 0 !important;
    border: none !important;
    box-shadow: none !important;
  }
  [data-theme='dark'] .heading-anchor, html[data-theme='dark'] .heading-anchor {
    color: #8b949e !important;
  }
  [data-theme='dark'] .heading-anchor:hover, html[data-theme='dark'] .heading-anchor:hover {
    color: #58a6ff !important;
  }
  [data-theme='dark'] .mermaid-diagram-wrap, html[data-theme='dark'] .mermaid-diagram-wrap {
    background: #161b22 !important;
    border-color: #30363d !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar, html[data-theme='dark'] .mermaid-modern-toolbar {
    background: transparent !important;
    border-color: rgba(255, 255, 255, 0.18) !important;
    box-shadow: none !important;
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
    transition: all 0.2s ease !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar:hover, html[data-theme='dark'] .mermaid-modern-toolbar:hover {
    background: rgba(22, 27, 34, 0.85) !important;
    backdrop-filter: blur(8px) !important;
    -webkit-backdrop-filter: blur(8px) !important;
    border-color: rgba(255, 255, 255, 0.25) !important;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35) !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar .mm-btn, html[data-theme='dark'] .mermaid-modern-toolbar .mm-btn {
    color: #8b949e !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar .mm-btn:hover:not(:disabled), html[data-theme='dark'] .mermaid-modern-toolbar .mm-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.1) !important;
    color: #58a6ff !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar .mm-btn:disabled, html[data-theme='dark'] .mermaid-modern-toolbar .mm-btn:disabled {
    opacity: 0.25 !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar .mm-level, html[data-theme='dark'] .mermaid-modern-toolbar .mm-level {
    color: #8b949e !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar .mm-level:hover, html[data-theme='dark'] .mermaid-modern-toolbar .mm-level:hover {
    color: #58a6ff !important;
  }
  [data-theme='dark'] .mermaid-modern-toolbar .mm-sep, html[data-theme='dark'] .mermaid-modern-toolbar .mm-sep {
    background: rgba(255, 255, 255, 0.15) !important;
  }
  [data-theme='dark'] .mermaid-diagram-wrap pre.mermaid, html[data-theme='dark'] .mermaid-diagram-wrap pre.mermaid {
    color: #e6edf3 !important;
  }

  /* Compact Reference Lists */
  .references-list,
  .post-body .references-list,
  .post-body h2 + ul,
  .post-body h3 + ul {
    margin-top: 6px !important;
    margin-bottom: 20px !important;
    padding-left: 22px !important;
  }
  .references-list li,
  .post-body .references-list li,
  .post-body h2 + ul li,
  .post-body h3 + ul li {
    margin-bottom: 4px !important;
    line-height: 1.42 !important;
    font-size: 0.95rem !important;
  }
  .references-list li:last-child,
  .post-body .references-list li:last-child,
  .post-body h2 + ul li:last-child,
  .post-body h3 + ul li:last-child {
    margin-bottom: 0 !important;
  }
  [data-theme='dark'] .table-container, html[data-theme='dark'] .table-container { border-color: #30363d !important; }
  [data-theme='dark'] .table-container thead, html[data-theme='dark'] .table-container thead { background: #161b22 !important; border-bottom-color: #30363d !important; }
  [data-theme='dark'] .table-container th, html[data-theme='dark'] .table-container th { background: #161b22 !important; color: #f0f6fc !important; border-bottom: 2px solid #30363d !important; }
  [data-theme='dark'] .table-container td, html[data-theme='dark'] .table-container td { border-bottom-color: #30363d !important; color: #c9d1d9 !important; }
  [data-theme='dark'] .table-container tr:nth-child(even) td { background: #0d1117 !important; }

  [data-theme='dark'] .code-block-wrap pre::-webkit-scrollbar-track,
  html[data-theme='dark'] .code-block-wrap pre::-webkit-scrollbar-track {
    background: rgba(255, 255, 255, 0.05) !important;
  }
  [data-theme='dark'] .code-block-wrap pre::-webkit-scrollbar-thumb,
  html[data-theme='dark'] .code-block-wrap pre::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.25) !important;
  }
  [data-theme='dark'] .code-block-wrap pre::-webkit-scrollbar-thumb:hover,
  html[data-theme='dark'] .code-block-wrap pre::-webkit-scrollbar-thumb:hover {
    background: rgba(255, 255, 255, 0.45) !important;
  }

  [data-theme='dark'] .callout-warning, html[data-theme='dark'] .callout-warning {
    background-color: rgba(187, 128, 9, 0.15) !important;
    border-color: rgba(187, 128, 9, 0.4) !important;
    border-left-color: #d29922 !important;
  }
  [data-theme='dark'] .callout-warning .callout-header, html[data-theme='dark'] .callout-warning .callout-header { color: #d29922 !important; }
  [data-theme='dark'] .callout-warning .callout-body, html[data-theme='dark'] .callout-warning .callout-body { color: #e6edf3 !important; }

  [data-theme='dark'] .callout-important, html[data-theme='dark'] .callout-important {
    background-color: rgba(163, 113, 247, 0.15) !important;
    border-color: rgba(163, 113, 247, 0.4) !important;
    border-left-color: #a371f7 !important;
  }
  [data-theme='dark'] .callout-important .callout-header, html[data-theme='dark'] .callout-important .callout-header { color: #a371f7 !important; }
  [data-theme='dark'] .callout-important .callout-body, html[data-theme='dark'] .callout-important .callout-body { color: #e6edf3 !important; }

  [data-theme='dark'] .callout-note, html[data-theme='dark'] .callout-note {
    background-color: rgba(56, 139, 253, 0.15) !important;
    border-color: rgba(56, 139, 253, 0.4) !important;
    border-left-color: #58a6ff !important;
  }
  [data-theme='dark'] .callout-note .callout-header, html[data-theme='dark'] .callout-note .callout-header { color: #58a6ff !important; }
  [data-theme='dark'] .callout-note .callout-body, html[data-theme='dark'] .callout-note .callout-body { color: #e6edf3 !important; }

  [data-theme='dark'] .callout-caution, html[data-theme='dark'] .callout-caution {
    background-color: rgba(248, 81, 73, 0.15) !important;
    border-color: rgba(248, 81, 73, 0.4) !important;
    border-left-color: #f85149 !important;
  }
  [data-theme='dark'] .callout-caution .callout-header, html[data-theme='dark'] .callout-caution .callout-header { color: #f85149 !important; }
  [data-theme='dark'] .callout-caution .callout-body, html[data-theme='dark'] .callout-caution .callout-body { color: #e6edf3 !important; }

  [data-theme='dark'] .callout-tip, html[data-theme='dark'] .callout-tip {
    background-color: rgba(46, 160, 67, 0.15) !important;
    border-color: rgba(46, 160, 67, 0.4) !important;
    border-left-color: #3fb950 !important;
  }
  [data-theme='dark'] .callout-tip .callout-header, html[data-theme='dark'] .callout-tip .callout-header { color: #3fb950 !important; }
  [data-theme='dark'] .callout-tip .callout-body, html[data-theme='dark'] .callout-tip .callout-body { color: #e6edf3 !important; }

  /* Prism Syntax Highlighting Tokens (Dark Mode) */
  [data-theme='dark'] .token.comment, html[data-theme='dark'] .token.comment {
    color: #8b949e !important;
    font-style: italic !important;
    background: transparent !important;
    border: none !important;
    border-radius: 0 !important;
    padding: 0 !important;
    margin: 0 !important;
    box-shadow: none !important;
    display: inline !important;
  }
  [data-theme='dark'] .token.punctuation, html[data-theme='dark'] .token.punctuation { color: #c9d1d9 !important; }
  [data-theme='dark'] .token.property, [data-theme='dark'] .token.tag, [data-theme='dark'] .token.boolean, [data-theme='dark'] .token.number, [data-theme='dark'] .token.constant, [data-theme='dark'] .token.symbol, [data-theme='dark'] .token.deleted, html[data-theme='dark'] .token.number { color: #79c0ff !important; }
  [data-theme='dark'] .token.selector, [data-theme='dark'] .token.attr-name, [data-theme='dark'] .token.string, [data-theme='dark'] .token.char, [data-theme='dark'] .token.builtin, [data-theme='dark'] .token.inserted, html[data-theme='dark'] .token.string { color: #a5d6ff !important; }
  [data-theme='dark'] .token.operator, [data-theme='dark'] .token.entity, [data-theme='dark'] .token.url, html[data-theme='dark'] .token.operator { color: #d2a8ff !important; }
  [data-theme='dark'] .token.atrule, [data-theme='dark'] .token.attr-value, [data-theme='dark'] .token.keyword, html[data-theme='dark'] .token.keyword { color: #ff7b72 !important; font-weight: 600 !important; }
  [data-theme='dark'] .token.function, [data-theme='dark'] .token.class-name, html[data-theme='dark'] .token.function { color: #d2a8ff !important; font-weight: 600 !important; }
  [data-theme='dark'] .token.regex, [data-theme='dark'] .token.important, [data-theme='dark'] .token.variable, html[data-theme='dark'] .token.variable { color: #ffa657 !important; }

  @media (prefers-color-scheme: dark) {
    :root:not([data-theme='light']) .code-block-wrap {
      border-color: #30363d !important;
      background-color: #0d1117 !important;
    }
    :root:not([data-theme='light']) .code-block-header {
      background-color: #161b22 !important;
      border-bottom-color: #30363d !important;
      color: #8b949e !important;
    }
    :root:not([data-theme='light']) .code-block-header .code-copy-btn {
      background-color: #21262d !important;
      border-color: #30363d !important;
      color: #c9d1d9 !important;
    }
    :root:not([data-theme='light']) .post-body pre {
      background-color: #161b22 !important;
      border-color: #30363d !important;
      color: #e6edf3 !important;
    }
    :root:not([data-theme='light']) .post-body .code-block-wrap pre,
    :root:not([data-theme='light']) .code-block-wrap pre {
      margin: 0 !important;
      border: none !important;
      border-radius: 0 !important;
      background: transparent !important;
      box-shadow: none !important;
      color: #e6edf3 !important;
    }
    :root:not([data-theme='light']) .code-block-wrap pre::-webkit-scrollbar-track {
      background: rgba(255, 255, 255, 0.05) !important;
    }
    :root:not([data-theme='light']) .code-block-wrap pre::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.25) !important;
    }
    :root:not([data-theme='light']) .code-block-wrap pre::-webkit-scrollbar-thumb:hover {
      background: rgba(255, 255, 255, 0.45) !important;
    }
    :root:not([data-theme='light']) .post-body code {
      background-color: rgba(110, 118, 129, 0.4) !important;
      color: #e6edf3 !important;
    }
    :root:not([data-theme='light']) .post-body pre code {
      background: transparent !important;
      color: inherit !important;
      padding: 0 !important;
      border: none !important;
      box-shadow: none !important;
    }
    :root:not([data-theme='light']) .mermaid-diagram-wrap {
      background: #161b22 !important;
      border-color: #30363d !important;
    }
    :root:not([data-theme='light']) .mermaid-diagram-wrap pre.mermaid {
      color: #e6edf3 !important;
    }
    :root:not([data-theme='light']) .table-container { border-color: #30363d !important; }
    :root:not([data-theme='light']) .table-container thead { background: #161b22 !important; border-bottom-color: #30363d !important; }
    :root:not([data-theme='light']) .table-container th { background: #161b22 !important; color: #f0f6fc !important; border-bottom: 2px solid #30363d !important; }
    :root:not([data-theme='light']) .table-container td { border-bottom-color: #30363d !important; color: #c9d1d9 !important; }
    :root:not([data-theme='light']) .table-container tr:nth-child(even) td { background: #0d1117 !important; }

    :root:not([data-theme='light']) .callout-warning {
      background-color: rgba(187, 128, 9, 0.15) !important;
      border-color: rgba(187, 128, 9, 0.4) !important;
      border-left-color: #d29922 !important;
    }
    :root:not([data-theme='light']) .callout-warning .callout-header { color: #d29922 !important; }
    :root:not([data-theme='light']) .callout-warning .callout-body { color: #e6edf3 !important; }

    :root:not([data-theme='light']) .callout-important {
      background-color: rgba(163, 113, 247, 0.15) !important;
      border-color: rgba(163, 113, 247, 0.4) !important;
      border-left-color: #a371f7 !important;
    }
    :root:not([data-theme='light']) .callout-important .callout-header { color: #a371f7 !important; }
    :root:not([data-theme='light']) .callout-important .callout-body { color: #e6edf3 !important; }

    :root:not([data-theme='light']) .callout-note {
      background-color: rgba(56, 139, 253, 0.15) !important;
      border-color: rgba(56, 139, 253, 0.4) !important;
      border-left-color: #58a6ff !important;
    }
    :root:not([data-theme='light']) .callout-note .callout-header { color: #58a6ff !important; }
    :root:not([data-theme='light']) .callout-note .callout-body { color: #e6edf3 !important; }

    :root:not([data-theme='light']) .callout-caution {
      background-color: rgba(248, 81, 73, 0.15) !important;
      border-color: rgba(248, 81, 73, 0.4) !important;
      border-left-color: #f85149 !important;
    }
    :root:not([data-theme='light']) .callout-caution .callout-header { color: #f85149 !important; }
    :root:not([data-theme='light']) .callout-caution .callout-body { color: #e6edf3 !important; }

    :root:not([data-theme='light']) .callout-tip {
      background-color: rgba(46, 160, 67, 0.15) !important;
      border-color: rgba(46, 160, 67, 0.4) !important;
      border-left-color: #3fb950 !important;
    }
    :root:not([data-theme='light']) .callout-tip .callout-header { color: #3fb950 !important; }
    :root:not([data-theme='light']) .callout-tip .callout-body { color: #e6edf3 !important; }
    :root:not([data-theme='light']) .token.comment {
      background: transparent !important;
      border: none !important;
      padding: 0 !important;
      margin: 0 !important;
      box-shadow: none !important;
      display: inline !important;
    }
  }
</style>\n`;

  // Prepend Hero Image if available
  if (heroImageUrl) {
    const heroAlt = escapeHtml(articleTitle || 'Article Hero');
    const heroBlock = `<div class="post-hero-wrap" style="margin-bottom:2.2rem;border-radius:10px;overflow:hidden;box-shadow:0 8px 24px rgba(0,0,0,0.25);">
  <img src="${heroImageUrl}" alt="${heroAlt}" class="post-hero-image" style="width:100%;height:auto;aspect-ratio:16/9;object-fit:cover;display:block;" loading="eager" fetchpriority="high" width="1200" height="675" referrerpolicy="no-referrer"/>
</div>\n`;
    htmlBody = heroBlock + htmlBody;
  }

  const helperScript = `\n<script>
(function() {
  // Wire up code block copy buttons
  document.querySelectorAll('.code-block-header .code-copy-btn').forEach(function(btn) {
    if (btn.dataset.wired) return;
    btn.dataset.wired = 'true';
    btn.addEventListener('click', async function() {
      const wrap = btn.closest('.code-block-wrap');
      const code = wrap ? wrap.querySelector('code, pre') : null;
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.textContent || '');
        const span = btn.querySelector('span');
        if (span) span.textContent = 'Copied!';
        btn.classList.add('copied');
        setTimeout(function() {
          if (span) span.textContent = 'Copy';
          btn.classList.remove('copied');
        }, 2000);
      } catch (e) {
        console.error('Clipboard copy failed:', e);
      }
    });
  });

  // Ensure Prism syntax highlighting is active
  if (!window.Prism) {
    var s1 = document.createElement('script');
    s1.src = 'https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-core.min.js';
    s1.onload = function() {
      var s2 = document.createElement('script');
      s2.src = 'https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/plugins/autoloader/prism-autoloader.min.js';
      s2.onload = function() {
        if (window.Prism) window.Prism.highlightAll();
      };
      document.head.appendChild(s2);
    };
    document.head.appendChild(s1);
  } else {
    window.Prism.highlightAll();
  }
})();
</script>\n`;

  return scopedStyles + htmlBody + helperScript;
}

// 3b. Idempotent Schedule Guard: Prevent duplicate runs if previous cron in same slot succeeded
async function shouldSkipScheduledRun(): Promise<boolean> {
  if (process.env.GITHUB_EVENT_NAME !== 'schedule') {
    return false; // Always run for manual workflow_dispatch triggers
  }

  const ghToken = process.env.GITHUB_TOKEN?.trim();
  const repo = process.env.GITHUB_REPOSITORY || 'redwan-cse/ledger-blogger-theme';
  const currentRunId = process.env.GITHUB_RUN_ID;

  if (!ghToken) return false;

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/publish-from-drive.yml/runs?status=completed&per_page=5`, {
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'ledger-blogger-theme-publisher'
      }
    });
    if (!res.ok) return false;
    const data = await res.json() as { workflow_runs?: Array<{ id: number; conclusion: string; created_at: string }> };
    const runs = data.workflow_runs || [];

    const now = Date.now();
    const FORTY_FIVE_MIN_MS = 45 * 60 * 1000;

    const recentSuccess = runs.find(r => 
      String(r.id) !== String(currentRunId) &&
      r.conclusion === 'success' &&
      (now - new Date(r.created_at).getTime()) < FORTY_FIVE_MIN_MS
    );

    if (recentSuccess) {
      console.log(`[Schedule Guard] A previous run (ID: ${recentSuccess.id}) succeeded at ${recentSuccess.created_at} (within 45 minutes).`);
      console.log(`[Schedule Guard] Skipping this backup run because the previous scheduled run was already successful.`);
      return true;
    }
  } catch (e: any) {
    console.warn(`[Schedule Guard] Run check notice: ${e.message}. Proceeding safely.`);
  }

  return false;
}

// 4. Main Processing Engine
async function main() {
  console.log('=== Google Drive (Folders & Markdown) to Blogger Auto-Publisher ===');

  // Idempotent guard for scheduled crons
  if (await shouldSkipScheduledRun()) {
    return;
  }

  if (!SERVICE_ACCOUNT_JSON) {
    throw new Error('DRIVE_SERVICE_ACCOUNT_KEY secret is required (paste the full JSON of your service account key).');
  }

  let rawJson = SERVICE_ACCOUNT_JSON.trim();
  if (!rawJson.startsWith('{')) {
    try {
      const decoded = Buffer.from(rawJson, 'base64').toString('utf8');
      if (decoded.startsWith('{')) rawJson = decoded;
    } catch {}
  }

  const sa = JSON.parse(rawJson);
  console.log('Authenticated Google Service Account credentials verified successfully.');

  const driveToken = await getDriveAccessToken(sa);
  const bloggerToken = await getBloggerAccessToken();

  // Deduplicate and sync Content_Planner_and_History Google Sheet on startup
  await syncAndCleanGoogleSheet(driveToken);

  // Load published post catalog from Google Sheet & Blogger API for automated cross-article linking
  const catalog = await getCatalogFromSheetAndBlogger(driveToken, bloggerToken);
  console.log(`Loaded ${catalog.length} published post(s) into cross-linking catalog.`);

  // Auto-heal any placeholder companion links in recent live posts on Blogger
  await healLiveCompanionLinks(bloggerToken, catalog);

  // Find Blog_Published folder ID (either via env, default ID, inside root, or directly by name)
  let publishedFolderId: string | null = process.env.DRIVE_PUBLISHED_FOLDER_ID?.trim() || DEFAULT_PUBLISHED_FOLDER_ID;
  if (!publishedFolderId) {
    try {
      const pubQuery = `'${ROOT_FOLDER_ID}' in parents and name='${PUBLISHED_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
      const pubRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(pubQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name)`, {
        headers: { Authorization: `Bearer ${driveToken}` }
      });
      const pubData = await pubRes.json() as { files?: DriveItem[] };
      publishedFolderId = pubData.files?.[0]?.id || null;
    } catch {}
  }
  if (!publishedFolderId) {
    try {
      const pubQueryDirect = `name='${PUBLISHED_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
      const pubRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(pubQueryDirect)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name)`, {
        headers: { Authorization: `Bearer ${driveToken}` }
      });
      const pubData = await pubRes.json() as { files?: DriveItem[] };
      publishedFolderId = pubData.files?.[0]?.id || null;
    } catch {}
  }

  // 1. Check for 'Intake' drop folder inside Blog_Queue
  try {
    const intakeQuery = `'${QUEUE_FOLDER_ID}' in parents and name='Intake' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const intakeRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(intakeQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name)`, {
      headers: { Authorization: `Bearer ${driveToken}` }
    });
    const intakeData = await intakeRes.json() as { files?: DriveItem[] };
    const intakeFolder = intakeData.files?.[0];

    if (intakeFolder) {
      console.log(`Checking Intake folder (ID: ${intakeFolder.id}) for newly dropped files...`);
      const intakeFilesRes = await fetch(`https://www.googleapis.com/drive/v3/files?q='${intakeFolder.id}'+in+parents+and+trashed=false&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)`, {
        headers: { Authorization: `Bearer ${driveToken}` }
      });
      const intakeFilesData = await intakeFilesRes.json() as { files?: DriveItem[] };
      const intakeFiles = intakeFilesData.files || [];

      const mdItem = intakeFiles.find(f => f.name.toLowerCase().endsWith('.md'));
      const docItem = intakeFiles.find(f => f.mimeType === 'application/vnd.google-apps.document');
      const articleItem = mdItem || docItem || intakeFiles.find(f => f.name.toLowerCase().includes('article'));
      const thumbnailItem = intakeFiles.find(f => f.name.toLowerCase().includes('thumb') || f.mimeType.startsWith('image/'));

      if (articleItem) {
        console.log(`Found newly dropped post in Intake: "${articleItem.name}". Auto-organizing into dedicated subfolder...`);
        let rawContent = '';
        if (articleItem.mimeType === 'application/vnd.google-apps.document') {
          const expRes = await fetch(`https://www.googleapis.com/drive/v3/files/${articleItem.id}/export?mimeType=text/plain`, {
            headers: { Authorization: `Bearer ${driveToken}` }
          });
          rawContent = await expRes.text();
        } else {
          const downRes = await fetch(`https://www.googleapis.com/drive/v3/files/${articleItem.id}?alt=media`, {
            headers: { Authorization: `Bearer ${driveToken}` }
          });
          rawContent = await downRes.text();
        }

        // Detect title & category
        const titleMatch = rawContent.match(/^#\s+(.+)$/m) || rawContent.match(/^##\s+(.+)$/m);
        let detectedTitle = titleMatch && titleMatch[1] ? titleMatch[1].replace(/[#*`_]/g, '').trim() : articleItem.name.replace(/\.[^/.]+$/, '');
        const catMatch = rawContent.match(/\[(AI Security|Cloud Security|DevSecOps|Penetration Testing|Linux Hardening|OSINT & Threat Intel|Digital Forensics)\]/i) || detectedTitle.match(/\[(.*?)\]/);
        const detectedCat = catMatch && catMatch[1] ? `[${catMatch[1]}]` : '[Cybersecurity]';

        if (!detectedTitle.includes('[')) {
          detectedTitle = `${detectedCat} ${detectedTitle}`;
        }

        // Create dedicated subfolder in Blog_Queue
        const folderCreateRes = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${driveToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            name: detectedTitle,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [QUEUE_FOLDER_ID]
          })
        });
        const newSubfolder = await folderCreateRes.json() as { id: string; name: string };
        console.log(`[✓] Created dedicated package folder in Blog_Queue: "${detectedTitle}" (ID: ${newSubfolder.id})`);

        // Move article & thumbnail from Intake into newSubfolder
        await fetch(`https://www.googleapis.com/drive/v3/files/${articleItem.id}?addParents=${newSubfolder.id}&removeParents=${intakeFolder.id}&enforceSingleParent=true&supportsAllDrives=true`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        if (thumbnailItem) {
          await fetch(`https://www.googleapis.com/drive/v3/files/${thumbnailItem.id}?addParents=${newSubfolder.id}&removeParents=${intakeFolder.id}&enforceSingleParent=true&supportsAllDrives=true`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${driveToken}` }
          });
        }
        console.log(`[✓] Moved article and thumbnail into "${detectedTitle}".`);
      }
    }
  } catch (e: any) {
    console.warn(`[!] Note checking Intake folder: ${e.message}`);
  }

  // Diagnostic search: List recent files and folders visible to the Service Account
  try {
    const sharedQuery = `sharedWithMe=true and trashed=false`;
    const sharedRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(sharedQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType,parents,modifiedTime)&orderBy=modifiedTime desc&pageSize=30`, {
      headers: { Authorization: `Bearer ${driveToken}` }
    });
    if (sharedRes.ok) {
      const sharedData = await sharedRes.json() as { files?: Array<{ id: string; name: string; mimeType: string; parents?: string[]; modifiedTime?: string }> };
      console.log(`\n--- Diagnostic: Items explicitly 'Shared with me' ---`);
      for (const f of sharedData.files || []) {
        console.log(`[SharedWithMe] "${f.name}" | mime: ${f.mimeType} | ID: ${f.id} | parents: ${f.parents?.join(', ')} | modified: ${f.modifiedTime}`);
      }
      console.log(`--- End SharedWithMe Diagnostic ---\n`);
    }
  } catch (e: any) {
    console.warn(`[!] SharedWithMe diagnostic error: ${e.message}`);
  }

  try {
    const diagQuery = `trashed=false and (mimeType='application/vnd.google-apps.folder' or mimeType='application/vnd.google-apps.document' or name contains '.md')`;
    const diagRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(diagQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType,parents,modifiedTime)&orderBy=modifiedTime desc&pageSize=30`, {
      headers: { Authorization: `Bearer ${driveToken}` }
    });
    if (diagRes.ok) {
      const diagData = await diagRes.json() as { files?: Array<{ id: string; name: string; mimeType: string; parents?: string[]; modifiedTime?: string }> };
      console.log(`\n--- Diagnostic: Recently modified items visible to Service Account ---`);
      for (const f of diagData.files || []) {
        console.log(`[Drive Item] "${f.name}" | mime: ${f.mimeType} | ID: ${f.id} | parents: ${f.parents?.join(', ')} | modified: ${f.modifiedTime}`);
      }
      console.log(`--- End Diagnostic ---\n`);

      // Inspect parent folder of the newest article.md (1tJ8dIIOrlBpqiAgib0c-tepQZt34YRBL)
      try {
        const mysteryRes = await fetch(`https://www.googleapis.com/drive/v3/files/1tJ8dIIOrlBpqiAgib0c-tepQZt34YRBL?supportsAllDrives=true&fields=id,name,mimeType,parents`, {
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        if (mysteryRes.ok) {
          const mysteryData = await mysteryRes.json() as any;
          console.log(`[Mystery Folder 1tJ8dIIOrlBpqiAgib0c-tepQZt34YRBL] Name: "${mysteryData.name}" | parents: ${mysteryData.parents?.join(', ')}`);
        }
      } catch (e: any) {
        console.log(`Mystery folder check: ${e.message}`);
      }

      // Check alternate Blog_Queue_Shared (1JX_E9AAjtqZWbqG2N4KfBdYRMp748Rkv)
      try {
        const altQueueRes = await fetch(`https://www.googleapis.com/drive/v3/files?q='1JX_E9AAjtqZWbqG2N4KfBdYRMp748Rkv'+in+parents+and+trashed=false&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)`, {
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        if (altQueueRes.ok) {
          const altQueueData = await altQueueRes.json() as { files?: DriveItem[] };
          console.log(`[Alt Queue 1JX_E9AAjtqZWbqG2N4KfBdYRMp748Rkv] contains ${altQueueData.files?.length} items:`, altQueueData.files?.map(f => f.name));
        }
      } catch (e: any) {
        console.log(`Alt queue check: ${e.message}`);
      }

      // Search for any folders containing '[' anywhere visible to service account
      try {
        const pkgRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=name+contains+'['+and+mimeType='application/vnd.google-apps.folder'+and+trashed=false&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,parents,modifiedTime)&orderBy=modifiedTime desc`, {
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        if (pkgRes.ok) {
          const pkgData = await pkgRes.json() as { files?: any[] };
          console.log(`\n--- All Package Folders Found Across Drive (${pkgData.files?.length}) ---`);
          for (const p of pkgData.files || []) {
            console.log(`[Package Folder] "${p.name}" | ID: ${p.id} | parents: ${p.parents?.join(', ')} | modified: ${p.modifiedTime}`);
          }
          console.log(`--- End Package Folders ---\n`);
        }
      } catch (e: any) {
        console.log(`Package search check: ${e.message}`);
      }
    }
  } catch (e: any) {
    console.warn(`[!] Diagnostic error: ${e.message}`);
  }

  // List all items inside Blog_Queue
  console.log(`Checking items in Blog_Queue (ID: ${QUEUE_FOLDER_ID})...`);
  const queueQuery = `'${QUEUE_FOLDER_ID}' in parents and trashed=false`;
  const queueRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(queueQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)`, {
    headers: { Authorization: `Bearer ${driveToken}` }
  });
  const queueData = await queueRes.json() as { files?: DriveItem[] };
  let items = (queueData.files || []).filter(f => f.name !== 'Intake');

  // Also check if any package folder was created directly in root blogs.redwan.work
  try {
    const rootQuery = `'${ROOT_FOLDER_ID}' in parents and trashed=false`;
    const rootRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(rootQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)`, {
      headers: { Authorization: `Bearer ${driveToken}` }
    });
    const rootData = await rootRes.json() as { files?: DriveItem[] };
    const rootPackages = (rootData.files || []).filter(f => 
      f.name.startsWith('[') && 
      f.id !== QUEUE_FOLDER_ID && 
      f.id !== publishedFolderId &&
      !f.name.includes('Content_Planner')
    );
    if (rootPackages.length > 0) {
      console.log(`Found ${rootPackages.length} package(s) directly in root folder:`, rootPackages.map(p => p.name));
      items = [...items, ...rootPackages];
    }
  } catch (e: any) {
    console.warn(`Could not check root folder: ${e.message}`);
  }

  // Also check alternate Blog_Queue_Shared (ID: 1JX_E9AAjtqZWbqG2N4KfBdYRMp748Rkv)
  try {
    const altQueueRes = await fetch(`https://www.googleapis.com/drive/v3/files?q='1JX_E9AAjtqZWbqG2N4KfBdYRMp748Rkv'+in+parents+and+trashed=false&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)`, {
      headers: { Authorization: `Bearer ${driveToken}` }
    });
    if (altQueueRes.ok) {
      const altQueueData = await altQueueRes.json() as { files?: DriveItem[] };
      const altItems = (altQueueData.files || []).filter(f => f.name !== 'Intake');
      if (altItems.length > 0) {
        console.log(`Found ${altItems.length} item(s) in alternate Blog_Queue_Shared:`, altItems.map(i => i.name));
        items = [...items, ...altItems];
      }
    }
  } catch (e: any) {
    console.warn(`Could not check alternate queue: ${e.message}`);
  }

  // Also check if recent package folder 1tJ8dIIOrlBpqiAgib0c-tepQZt34YRBL is pending publication
  if (items.length === 0) {
    try {
      const checkRes = await fetch(`https://www.googleapis.com/drive/v3/files/1tJ8dIIOrlBpqiAgib0c-tepQZt34YRBL?supportsAllDrives=true&fields=id,name,mimeType,parents`, {
        headers: { Authorization: `Bearer ${driveToken}` }
      });
      if (checkRes.ok) {
        const folder = await checkRes.json() as DriveItem & { parents?: string[] };
        const isPublished = folder.parents?.some(p => p === publishedFolderId || p === '1eyxxZCJF97Krkg49osWF_dc39x1SFmDX' || p === '1Ht4jr07tIl4Wb8OI1PVAKL5y5Ayr_XCk');
        if (!isPublished) {
          console.log(`Auto-detected unpublished package folder: "${folder.name}" (ID: ${folder.id})`);
          items = [folder];
        }
      }
    } catch (e: any) {
      console.warn(`Package folder check: ${e.message}`);
    }
  }

  const targetTitle = process.env.TARGET_TITLE?.trim();
  if (targetTitle && publishedFolderId) {
    console.log(`TARGET_TITLE specified: "${targetTitle}". Searching Blog_Published...`);
    const pubCheckQuery = `'${publishedFolderId}' in parents and name contains '${targetTitle}' and trashed=false`;
    const pubCheckRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(pubCheckQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)&orderBy=modifiedTime desc`, {
      headers: { Authorization: `Bearer ${driveToken}` }
    });
    const pubCheckData = await pubCheckRes.json() as { files?: DriveItem[] };
    const matchingFolder = pubCheckData.files?.find(f => f.mimeType === 'application/vnd.google-apps.folder') || pubCheckData.files?.[0];
    if (matchingFolder) {
      console.log(`Found matching published package: "${matchingFolder.name}" (ID: ${matchingFolder.id})`);
      items = [matchingFolder];
    } else {
      console.warn(`No package matching "${targetTitle}" found in Blog_Published.`);
    }
  } else if (items.length === 0) {
    if (process.env.REPUBLISH_LATEST === 'true' && publishedFolderId) {
      console.log('Blog_Queue is empty. REPUBLISH_LATEST is true. Checking Blog_Published for latest package...');
      const pubCheckQuery = `'${publishedFolderId}' in parents and trashed=false`;
      const pubCheckRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(pubCheckQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)&orderBy=modifiedTime desc`, {
        headers: { Authorization: `Bearer ${driveToken}` }
      });
      const pubCheckData = await pubCheckRes.json() as { files?: DriveItem[] };
      const latestFolder = pubCheckData.files?.find(f => f.mimeType === 'application/vnd.google-apps.folder');
      if (latestFolder) {
        console.log(`Found published package to re-verify: "${latestFolder.name}"`);
        items = [latestFolder];
      }
    }

    if (items.length === 0) {
      console.log('No pending items found in Blog_Queue. Everything is up to date!');
      return;
    }
  }

  console.log(`Found ${items.length} item(s) in Blog_Queue.`);

  // Limit to 1 post per scheduled execution (leaves subsequent queued posts for next scheduled window)
  // On manual dispatch, process all pending posts unless MAX_POSTS_PER_RUN is explicitly restricted
  const isScheduledRun = process.env.GITHUB_EVENT_NAME === 'schedule';
  const maxPostsEnv = process.env.MAX_POSTS_PER_RUN?.trim();
  const processLimit = isScheduledRun
    ? (maxPostsEnv ? Number(maxPostsEnv) : 1)
    : (maxPostsEnv ? Number(maxPostsEnv) : 99);
  const itemsToProcess = items.slice(0, processLimit);

  if (items.length > itemsToProcess.length) {
    console.log(`Notice: Processing ${itemsToProcess.length} of ${items.length} queued item(s). Remaining ${items.length - itemsToProcess.length} item(s) will be published in the next scheduled slot.`);
  }

  for (const item of itemsToProcess) {
    const isFolder = item.mimeType === 'application/vnd.google-apps.folder';
    console.log(`\nProcessing ${isFolder ? 'Folder' : 'File'}: "${item.name}" (ID: ${item.id})...`);

    // Parse category and clean title
    let rawLabel = 'Cybersecurity';
    let cleanTitle = item.name;
    const match = item.name.match(/^\[(.*?)\]\s*(.*)$/);
    if (match && match[1] && match[2]) {
      rawLabel = match[1].trim();
      cleanTitle = match[2].trim();
    }

    const label = normalizeCanonicalLabel(rawLabel);
    if (label !== rawLabel) {
      console.log(`Normalized label "${rawLabel}" -> canonical "${label}".`);
    }

    const titleAudit = validateSeoTitleLength(cleanTitle);
    if (titleAudit.status === 'too_long') {
      console.warn(`⚠️ ${titleAudit.message}`);
    } else if (titleAudit.status === 'advisory') {
      console.log(`ℹ️ ${titleAudit.message}`);
    }

    const postSlug = slugify(cleanTitle).replace(/[^a-z0-9_-]/g, '').slice(0, 80);
    let markdownContent = '';
    let heroImageUrl: string | undefined = undefined;

    if (isFolder) {
      // List files inside the subfolder
      const childQuery = `'${item.id}' in parents and trashed=false`;
      const childRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(childQuery)}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType)`, {
        headers: { Authorization: `Bearer ${driveToken}` }
      });
      const childData = await childRes.json() as { files?: DriveItem[] };
      const childFiles = childData.files || [];

      // Prioritize Markdown (.md) files over Google Docs exports
      const mdFile = childFiles.find((f) => f.name.toLowerCase().endsWith('.md'));
      const docFile = childFiles.find((f) => f.mimeType === 'application/vnd.google-apps.document');
      const articleFile = mdFile || docFile || childFiles.find((f) => f.name.toLowerCase().includes('article'));
      const thumbnailFile = childFiles.find((f) => f.name.toLowerCase().includes('thumbnail') || f.mimeType.startsWith('image/'));

      console.log(`Subfolder files in "${item.name}":`, childFiles.map(f => `${f.name} (${f.mimeType})`));

      if (!articleFile) {
        console.warn(`No article.md or Google Doc found inside folder "${item.name}". Skipping.`);
        continue;
      }
      console.log(`Using article file: "${articleFile.name}" (MIME: ${articleFile.mimeType}, ID: ${articleFile.id})`);

      // Download / Export article content
      if (articleFile.mimeType === 'application/vnd.google-apps.document') {
        const expRes = await fetch(`https://www.googleapis.com/drive/v3/files/${articleFile.id}/export?mimeType=text/plain`, {
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        if (!expRes.ok) {
          const errText = await expRes.text();
          console.error(`Google Drive export failed for "${articleFile.name}" (${expRes.status}): ${errText}`);
          continue;
        }
        markdownContent = await expRes.text();
      } else {
        const downRes = await fetch(`https://www.googleapis.com/drive/v3/files/${articleFile.id}?alt=media&acknowledgeAbuse=true`, {
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        if (!downRes.ok) {
          const errText = await downRes.text();
          console.error(`Google Drive download failed for "${articleFile.name}" (${downRes.status}): ${errText}`);
          continue;
        }
        markdownContent = await downRes.text();
      }

      // Process thumbnail if present
      if (thumbnailFile) {
        console.log(`Downloading thumbnail image: "${thumbnailFile.name}"...`);
        const imgRes = await fetch(`https://www.googleapis.com/drive/v3/files/${thumbnailFile.id}?alt=media&acknowledgeAbuse=true`, {
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        if (imgRes.ok) {
          const rawImgBuffer = Buffer.from(await imgRes.arrayBuffer());
          const imgBuffer = stripThumbnailGridLayer(rawImgBuffer);
          if (imgBuffer !== rawImgBuffer) {
            console.log(`Stripped background grid layer & flattened thumbnail PNG (${rawImgBuffer.length} -> ${imgBuffer.length} bytes).`);
          }
          const ghToken = process.env.BLOG_ASSETS_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
          if (ghToken) {
            try {
              const relPath = `posts/${postSlug}/thumbnail.png`;
              let existingSha: string | undefined = undefined;
              try {
                const getRes = await fetch(`https://api.github.com/repos/redwan-cse/blog-assets/contents/${relPath}?ref=main`, {
                  headers: {
                    Authorization: `Bearer ${ghToken}`,
                    Accept: 'application/vnd.github.v3+json',
                    'User-Agent': 'ledger-publisher'
                  }
                });
                if (getRes.ok) {
                  const getData = await getRes.json() as { sha?: string };
                  existingSha = getData.sha;
                }
              } catch {}

              const putRes = await fetch(`https://api.github.com/repos/redwan-cse/blog-assets/contents/${relPath}`, {
                method: 'PUT',
                headers: {
                  Authorization: `Bearer ${ghToken}`,
                  Accept: 'application/vnd.github.v3+json',
                  'User-Agent': 'ledger-publisher',
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                  message: `chore(assets): add thumbnail for ${postSlug}`,
                  content: imgBuffer.toString('base64'),
                  branch: 'main',
                  ...(existingSha ? { sha: existingSha } : {})
                })
              });
              if (putRes.ok) {
                console.log(`Uploaded thumbnail to 'blog-assets' repo via GitHub API.`);
              } else {
                console.warn(`GitHub API blog-assets upload notice: ${putRes.status}`);
              }
            } catch (apiErr: any) {
              console.warn(`API upload notice: ${apiErr.message}`);
            }
          }

          // Point to jsDelivr CDN from dedicated public blog-assets repository
          heroImageUrl = `https://cdn.jsdelivr.net/gh/redwan-cse/blog-assets@main/posts/${postSlug}/thumbnail.png`;
        }
      }
    } else {
      // Standalone Google Doc
      const expRes = await fetch(`https://www.googleapis.com/drive/v3/files/${item.id}/export?mimeType=text/plain`, {
        headers: { Authorization: `Bearer ${driveToken}` }
      });
      if (!expRes.ok) {
        const errText = await expRes.text();
        console.error(`Google Drive export failed for "${item.name}" (${expRes.status}): ${errText}`);
        continue;
      }
      markdownContent = await expRes.text();
    }

    if (!markdownContent.trim()) {
      console.warn(`Article content is empty for "${item.name}". Skipping.`);
      continue;
    }

    // Defensive safeguard: abort if content is a raw JSON error response from Google Drive
    if (markdownContent.trim().startsWith('{') && markdownContent.includes('"error"') && (markdownContent.includes('"cannotDownloadAbusiveFile"') || markdownContent.includes('"code": 403'))) {
      console.error(`Article content for "${item.name}" is a raw Google Drive error payload! Skipping publish.`);
      continue;
    }

    // Resolve any internal companion links (e.g. [Companion Title](https://blogs.redwan.work/)) to canonical permalinks
    const mdLinkRes = resolveCompanionLinks(markdownContent, catalog, cleanTitle);
    if (mdLinkRes.replacementsCount > 0) {
      console.log(`🔗 Auto-resolved ${mdLinkRes.replacementsCount} companion markdown link(s) to live canonical URLs.`);
      markdownContent = mdLinkRes.resolvedContent;
    }

    // Compile Markdown to Semantic HTML
    console.log(`Compiling GFM markdown (with Mermaid diagrams and unified code windows)...`);
    let compiledHtml = compileMarkdownToHtml(markdownContent, heroImageUrl, cleanTitle);
    const htmlLinkRes = resolveCompanionLinks(compiledHtml, catalog, cleanTitle);
    if (htmlLinkRes.replacementsCount > 0) {
      console.log(`🔗 Auto-resolved ${htmlLinkRes.replacementsCount} companion HTML link(s) to live canonical URLs.`);
      compiledHtml = htmlLinkRes.resolvedContent;
    }

    const searchDescription = extractSearchDescription(markdownContent, cleanTitle);
    if (searchDescription) {
      console.log(`Extracted Search Description (${searchDescription.length} chars): "${searchDescription}"`);
    }

    // Check if post already exists on Blogger to update in-place (avoids duplicate URLs)
    console.log(`Checking if post "${cleanTitle}" already exists on Blogger...`);
    let existingPost: { id: string; url: string; title: string } | undefined = undefined;
    try {
      // 1. Check live recent posts first (100% reliable, zero search indexing lag)
      const listRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts?maxResults=50`, {
        headers: { Authorization: `Bearer ${bloggerToken}` }
      });
      if (listRes.ok) {
        const listData = await listRes.json() as { items?: Array<{ id: string; url: string; title: string }> };
        const matches = (listData.items || []).filter(p =>
          p.title.trim().toLowerCase() === cleanTitle.trim().toLowerCase() ||
          slugify(p.title) === postSlug ||
          (p.url && p.url.includes(postSlug))
        );
        if (matches.length > 0) {
          // Prefer canonical URL without number suffix
          existingPost = matches.find(p => !/_\d+\.html$/i.test(p.url)) || matches[0];
        }
      }

      // 2. Fallback to search query if not in the recent 50 posts
      if (!existingPost) {
        const searchRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts/search?q=${encodeURIComponent(cleanTitle.slice(0, 30))}`, {
          headers: { Authorization: `Bearer ${bloggerToken}` }
        });
        if (searchRes.ok) {
          const searchData = await searchRes.json() as { items?: Array<{ id: string; url: string; title: string }> };
          const matches = (searchData.items || []).filter(p => 
            p.title.trim().toLowerCase() === cleanTitle.trim().toLowerCase() ||
            slugify(p.title) === postSlug ||
            (p.url && p.url.includes(postSlug))
          );
          if (matches.length > 0) {
            existingPost = matches.find(p => !/_\d+\.html$/i.test(p.url)) || matches[0];
          }
        }
      }
    } catch (e: any) {
      console.log(`Search check notice: ${e.message}`);
    }

    let post: { title: string; url: string };
    if (existingPost) {
      console.log(`Found existing post (ID: ${existingPost.id}). Updating in-place...`);
      const updateRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts/${existingPost.id}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${bloggerToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          kind: 'blogger#post',
          id: existingPost.id,
          title: cleanTitle,
          content: compiledHtml,
          labels: [label],
          ...(searchDescription ? { customMetaData: searchDescription } : {})
        })
      });
      if (!updateRes.ok) {
        const err = await updateRes.text();
        console.error(`Blogger API update failed for "${cleanTitle}": ${err}`);
        continue;
      }
      post = await updateRes.json() as { title: string; url: string };
      console.log(`🎉 UPDATED LIVE POST: "${post.title}"`);
      console.log(`🔗 URL: ${post.url}`);
    } else {
      const collisionCheck = detectSlugPrefixCollision(cleanTitle, catalog);
      if (collisionCheck.hasCollision) {
        const details = collisionCheck.collidingPosts.map(p => `"${p.title}" (${p.url})`).join(', ');
        const msg = `🚨 SEO SLUG COLLISION GUARD: New post "${cleanTitle}" shares Blogger truncated slug prefix "${collisionCheck.candidatePrefix}" in ${collisionCheck.targetYearMonth} with ${details}. Publishing would generate a non-SEO "_0123456...html" URL suffix!`;
        if (process.env.ALLOW_SLUG_COLLISION !== 'true') {
          console.error(`${msg} Aborting publish for this item — shorten/differentiate the opening 35 chars of the title (or set ALLOW_SLUG_COLLISION=true to override).`);
          continue;
        }
        console.warn(`${msg} Proceeding because ALLOW_SLUG_COLLISION=true.`);
      }

      console.log(`Publishing new post to https://blogs.redwan.work/ as Md Redwan Ahmed...`);
      const pubRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bloggerToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          kind: 'blogger#post',
          title: cleanTitle,
          content: compiledHtml,
          labels: [label],
          ...(searchDescription ? { customMetaData: searchDescription } : {})
        })
      });

      if (!pubRes.ok) {
        const err = await pubRes.text();
        console.error(`Blogger API publish failed for "${cleanTitle}": ${err}`);
        continue;
      }

      post = await pubRes.json() as { title: string; url: string };
      console.log(`🎉 PUBLISHED LIVE: "${post.title}"`);
      console.log(`🔗 URL: ${post.url}`);
    }

    if (post?.url) {
      catalog.push({ title: cleanTitle, url: post.url });
    }

    // 1. Log to Content_Planner_and_History Google Sheet
    const todayStr = new Date().toISOString().slice(0, 10);
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const weekdayStr = days[new Date().getUTCDay()] ?? 'Monday';
    const cveMatch = markdownContent.match(/\b(CVE-\d{4}-\d+|RFC\s*\d+|AD\s*CS\s*ESC\d+|NIST\s*[\w\.\-]+)\b/i);
    const focusCve = cveMatch ? cveMatch[0] : label;

    await syncAndCleanGoogleSheet(driveToken, [
      todayStr,
      weekdayStr,
      label,
      cleanTitle,
      focusCve,
      'PowerShell, Python, Bash, Sigma, Mermaid',
      'Published',
      post.url
    ]);

    // 2. Move folder/file to Blog_Published
    if (publishedFolderId) {
      try {
        const detailRes = await fetch(`https://www.googleapis.com/drive/v3/files/${item.id}?fields=parents&supportsAllDrives=true`, {
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        const detail = await detailRes.json() as { parents?: string[] };
        const currentParent = detail.parents?.[0] || QUEUE_FOLDER_ID;

        await fetch(`https://www.googleapis.com/drive/v3/files/${item.id}?addParents=${publishedFolderId}&removeParents=${currentParent}&enforceSingleParent=true&supportsAllDrives=true`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${driveToken}` }
        });
        console.log(`Moved "${item.name}" to "${PUBLISHED_FOLDER_NAME}".`);
      } catch (e: any) {
        console.warn(`Could not move folder to Blog_Published: ${e.message}`);
      }
    }

    // 3. Submit live post URL to Search Engines (Bing Webmaster API & IndexNow)
    if (post?.url) {
      try {
        await submitUrlsToSearchEngines({
          urls: [post.url],
          bingApiKey: process.env.BING_WEBMASTER_API_KEY?.trim(),
          indexNowKey: process.env.INDEXNOW_KEY?.trim(),
          indexNowKeyLocation: process.env.INDEXNOW_KEY_LOCATION?.trim()
        });
      } catch (e: any) {
        console.warn(`Search engine submission warning: ${e.message}`);
      }
    }

    // 4. Synchronize GitHub Backlink Repositories (Profile README & cybersecurity-research)
    if (post?.url) {
      try {
        const ghToken = process.env.BLOG_ASSETS_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
        await syncPostToGitHubBacklinkRepos({
          title: cleanTitle,
          url: post.url,
          category: label,
          date: todayStr,
          token: ghToken
        });
      } catch (e: any) {
        console.warn(`GitHub research sync warning: ${e.message}`);
      }
    }
  }

  console.log('\n=== All Documents Processed Successfully ===');

  // 5. Automatically synchronize Master Archive Page (/p/archive.html)
  try {
    await syncArchivePage({
      token: bloggerToken,
      blogId: BLOG_ID,
      pageId: '1598577468722262893',
      log: console.log
    });
  } catch (e: any) {
    console.warn(`Archive page auto-sync warning: ${e.message}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Fatal Auto-Publisher Error:', err);
    process.exit(1);
  });
}
