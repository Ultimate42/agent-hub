import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import path from 'path';
import { config, dataDir } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Optional: a button, at the left of the pages' top bar, that goes to the other sites of the deployment. HUB_SITES_SCRIPT is the
 * URL of a script that defines a custom element named `<something>-sites`; HUB_SITES_KEY says which of its sites this hub is. The
 * hub serves the last copy it got (kept in the data folder), so its pages never wait for the server that gives it, and they show
 * no button while there is no copy. Not set: nothing changes.
 */
const ELEMENT = /customElements\.define\(\s*(['"`])([a-z][a-z0-9-]*-sites)\1/;
const file = path.join(dataDir, 'sites.js');
let script = '';
let element = '';
let looked = 0;

function use(text) {
  const found = ELEMENT.exec(text);
  if (!found) return false;
  script = text;
  element = found[2];
  return true;
}
if (config.sitesScript) try { use(readFileSync(file, 'utf8')); } catch { /* no copy yet */ }

async function refresh() {
  try {
    const reply = await fetch(config.sitesScript, { signal: AbortSignal.timeout(10000) });
    const text = await reply.text();
    if (text === script) return;
    if (!reply.ok || !use(text)) throw new Error(`HTTP ${reply.status}, not the expected script`);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file + '.part', text);
    renameSync(file + '.part', file);
  } catch (err) {
    logger.debug(`site switcher: ${err.message}; the last copy stays`);
  }
}

/** The last copy ('' = none), looked for again in the background at most once a minute, when a page or the script is asked for */
export function sitesScript() {
  if (config.sitesScript && Date.now() - looked > 60000) { looked = Date.now(); refresh(); }
  return script;
}

const key = config.sitesKey.replace(/[^\w-]/g, '');
const HEAD = `<script src="/assets/sites.js"></script>
<style>
  :root[data-sites-theme] .topbar { --surface: var(--sites-bar); --surface-2: var(--sites-hover); --line: var(--sites-line); --fg: var(--sites-text);
    --muted: var(--sites-muted); background: var(--surface); border-bottom: 1px solid var(--line); color: var(--fg); min-height: var(--sites-height); }
  .topbar { padding-left: var(--sites-inset, 24px); }
  #join-form { top: var(--sites-height, 57px); }
</style>`;
export const sitesHead = () => (sitesScript() ? HEAD : '');
export const sitesButton = () => (sitesScript() ? `<${element} site="${key}" compact><a href="/">Agent Hub</a></${element}>` : '');
sitesScript();
