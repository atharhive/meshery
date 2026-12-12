#!/usr/bin/env node
// Copyright Meshery Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//    http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Validates the docURL field of every model definition under
// content/en/extensions/models. Each docURL is published as the documentation
// link of an integration page on meshery.io, so a stale value ships a dead
// link to every visitor of that page.
//
// Usage:
//   node scripts/check-docurls.mjs              check shape and resolve every URL
//   node scripts/check-docurls.mjs --offline    check shape only, no network
//   node scripts/check-docurls.mjs --json       machine readable output
//
// Exit code is 1 when at least one docURL is malformed or does not resolve.

import { readdir, readFile } from 'node:fs/promises';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_DIR = join(ROOT, 'content', 'en', 'extensions', 'models');
const CONCURRENCY = 12;
const TIMEOUT_MS = 20000;

const args = new Set(process.argv.slice(2));
const offline = args.has('--offline');
const asJson = args.has('--json');

async function findModelFiles(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await findModelFiles(path)));
    } else if (entry.name === 'index.md') {
      out.push(path);
    }
  }
  return out;
}

function readDocURL(body) {
  const match = body.match(/^docURL:[ \t]*(.*)$/m);
  if (!match) return { value: null };
  return { value: match[1].replace(/\s+$/, '').replace(/^["']|["']$/g, '') };
}

// Front matter values are unquoted scalars, so anything with an inner space,
// a duplicated path slash, or a missing scheme is rejected here without a
// network round trip.
function shapeErrors(value) {
  const problems = [];
  if (!value) {
    problems.push('empty value');
    return problems;
  }
  if (/\s/.test(value)) problems.push('value contains whitespace');
  if (!/^https:\/\//.test(value)) problems.push('value is not an https URL');
  if (/\/{2,}/.test(value.replace(/^https:\/\//, ''))) problems.push('value contains a duplicated slash');
  try {
    new URL(value);
  } catch {
    problems.push('value is not a valid URL');
  }
  return problems;
}

async function resolves(value) {
  const attempt = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(value, {
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'user-agent': 'meshery-docs-docurl-check' },
      });
      return res.status;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const first = await attempt();
    if (first < 400) return first;
    return await attempt();
  } catch (err) {
    return 0;
  }
}

async function pool(items, size, worker) {
  const results = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

const files = (await findModelFiles(MODEL_DIR)).sort();
const entries = [];
for (const file of files) {
  const body = await readFile(file, 'utf8');
  const { value } = readDocURL(body);
  entries.push({ file: relative(ROOT, file), value, problems: shapeErrors(value) });
}

const withShape = entries.filter((entry) => entry.problems.length > 0);
const resolvable = entries.filter((entry) => entry.problems.length === 0);

if (!offline) {
  await pool(resolvable, CONCURRENCY, async (entry) => {
    const status = await resolves(entry.value);
    if (status === 0 || status >= 400) entry.problems.push(`does not resolve (${status || 'no response'})`);
  });
}

const failed = entries.filter((entry) => entry.problems.length > 0);

if (asJson) {
  console.log(JSON.stringify({ checked: entries.length, failed }, null, 2));
} else {
  for (const entry of failed) {
    console.log(`${entry.file}\n  ${entry.value || '(missing docURL)'}\n  - ${entry.problems.join('\n  - ')}`);
  }
  console.log(`\nChecked ${entries.length} model definitions${offline ? ' (offline)' : ''}. ${failed.length} failing.`);
}

process.exit(failed.length > 0 ? 1 : 0);
