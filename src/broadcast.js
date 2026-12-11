// Sends one approved template to a list of numbers, one at a time.
// Used by the builder's Broadcast page (localhost only).

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { cleanParam } = require('./clean');

const MAX_NUMBERS = 5000;
const GAP_MS = 250; // about 4 messages a second, well under Meta's throughput limit
const STOP_AFTER_FAILURES_IN_A_ROW = 5; // bad token or template: stop instead of failing every number
const LOG_DIR = path.join(__dirname, '..', 'data', 'broadcasts');

const mask = (phone) => `***${String(phone).slice(-4)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One number per line. Spaces, dashes, brackets and a leading + or 00 are removed.
// A 10-digit number gets the default country code (e.g. 91).
function parseNumbers(text, countryCode = '91') {
  const cc = String(countryCode || '').replace(/\D/g, '');
  const valid = [];
  const invalid = [];
  const seen = new Set();
  let duplicates = 0;
  String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .forEach((line, i) => {
      let n = line.replace(/[\s\-().]/g, '').replace(/^\+/, '').replace(/^00/, '');
      if (cc && /^\d{10}$/.test(n)) n = cc + n;
      else if (cc && /^0\d{10}$/.test(n)) n = cc + n.slice(1);
      if (!/^\d{11,15}$/.test(n)) return invalid.push({ line: i + 1, value: line.slice(0, 40) });
      if (seen.has(n)) return duplicates++;
      seen.add(n);
      valid.push(n);
    });
  return { valid, invalid, duplicates };
}

function checkTemplate({ template, language, params, headerImage }) {
  if (headerImage && !/^https:\/\/\S{1,2000}$/.test(headerImage)) return 'Header image must be an https:// link';
  if (!/^[a-z0-9_]{1,512}$/.test(template || '')) return 'Template name: lowercase letters, digits and _ only';
  if (!/^[a-zA-Z_]{2,10}$/.test(language || '')) return 'Language code is not valid (e.g. en, en_US, hi)';
  if (!Array.isArray(params) || params.length > 10) return 'Up to 10 template values';
  return null;
}

function createBroadcaster({ wa, logger = console }) {
  const jobs = new Map();
  let running = null;

  async function run(job) {
    await fs.mkdir(LOG_DIR, { recursive: true });
    const log = path.join(LOG_DIR, `${job.id}.csv`);
    await fs.writeFile(log, 'number,status,message_id_or_error\n');
    let failsInARow = 0;
    for (const to of job.numbers) {
      if (job.stopRequested) break;
      try {
        const id = await wa.send(to, job.message);
        job.sent++;
        failsInARow = 0;
        await fs.appendFile(log, `${to},sent,${id || ''}\n`);
      } catch (err) {
        job.failed++;
        failsInARow++;
        const reason = err.message.replace(/[\r\n,]/g, ' ').slice(0, 300);
        job.lastError = reason;
        await fs.appendFile(log, `${to},failed,${reason}\n`);
        logger.error(`Broadcast to ${mask(to)} failed:`, reason);
        if (failsInARow >= STOP_AFTER_FAILURES_IN_A_ROW) {
          job.stopReason = `Stopped after ${failsInARow} failures in a row. Last error: ${reason}`;
          break;
        }
      }
      await sleep(GAP_MS);
    }
    job.state = job.stopRequested ? 'stopped' : job.stopReason ? 'failed' : 'done';
    job.finishedAt = new Date().toISOString();
    job.logFile = path.relative(path.join(__dirname, '..'), log);
    logger.log(`Broadcast ${job.id} ${job.state}: ${job.sent} sent, ${job.failed} failed`);
  }

  function start({ numbers, template, language, params, headerImage }) {
    if (running && running.state === 'running') throw new Error('A broadcast is already running');
    if (!numbers.length) throw new Error('No valid numbers');
    if (numbers.length > MAX_NUMBERS) throw new Error(`Up to ${MAX_NUMBERS} numbers per broadcast`);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const job = {
      id: `${stamp}-${crypto.randomBytes(3).toString('hex')}`,
      state: 'running',
      template,
      total: numbers.length,
      sent: 0,
      failed: 0,
      numbers,
      message: { type: 'template', name: template, language, params: params.map((p) => cleanParam(p)), headerImage: headerImage || undefined },
      startedAt: new Date().toISOString(),
    };
    jobs.set(job.id, job);
    running = job;
    run(job).catch((err) => {
      job.state = 'failed';
      job.stopReason = err.message;
    });
    return job.id;
  }

  function status(id) {
    const job = jobs.get(id);
    if (!job) return null;
    const { numbers, message, stopRequested, ...rest } = job;
    return rest;
  }

  function stop(id) {
    const job = jobs.get(id);
    if (job && job.state === 'running') job.stopRequested = true;
    return Boolean(job);
  }

  return { start, status, stop };
}

module.exports = { parseNumbers, checkTemplate, createBroadcaster, MAX_NUMBERS };
