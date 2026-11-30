import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

// Scout's model-facing tools are registered with `deferred` exposure: they stay callable from other
// tools (Pi `ctx.executeTool`, codemode, `tool_search`, Daddy's parent-run proxy) without being
// declared to the model. This module decides when they are declared, so an ordinary coding request
// does not carry their schemas.
export const WORKER_TOOLS = Object.freeze(['scout_research', 'scout_brief_read']);
// Without an operator-selected catalog or web profile these cannot read or cite any source.
export const LOCAL_SOURCE_TOOLS = Object.freeze(['research_sources', 'research_read']);
export const SCOUT_TOOL_NAMES = Object.freeze([...WORKER_TOOLS, ...LOCAL_SOURCE_TOOLS, 'research_brief']);

// A user turn asks for research when it names Scout, research or its tools, invokes a Scout skill
// (`/skill:research` expands to `<skill name="research" ...>`), or asks to fact-check or cite sources.
// Words inside paths or identifiers (`research.test.js`, `scout_helper`) do not count.
const word = alternatives => new RegExp(`(?<![\\w./\\\\-])(?:${alternatives})(?![\\w/\\\\-]|\\.\\w)`, 'i');
const REQUEST = word('scout(?:-public|_research|_brief_read)?|research_brief|research(?:es|ed|ing|er)?|fact[- ]?check(?:s|ed|ing)?|cite (?:the |your )?sources');
const SKILL = /<skill name="(?:research|scout-public)"/;
const CATALOG_REQUEST = word('catalog(?:ue)?|research_sources|research_read');

export function researchRequested(prompt, { localSources = false } = {}) {
  if (typeof prompt !== 'string' || !prompt) return false;
  return REQUEST.test(prompt) || SKILL.test(prompt) || (localSources && CATALOG_REQUEST.test(prompt));
}

// Scout's own records on the active branch keep its tools declared after a reload, a compaction
// or another extension restoring an earlier tool loadout.
export function branchUsesScout(branch) {
  return Array.isArray(branch) && branch.some(entry => entry?.type === 'custom' &&
    typeof entry.customType === 'string' && entry.customType.startsWith('scout-'));
}

export function scoutToolsFor({ localSources = false } = {}) {
  return localSources ? [...SCOUT_TOOL_NAMES] : [...WORKER_TOOLS, 'research_brief'];
}

const real = path => { try { return realpathSync(path); } catch { return resolve(path); } };

// True when a `read` call opens one of this package's own skill files.
export function readsScoutSkill(input, cwd, skillFiles) {
  const path = input && typeof input === 'object' ? input.path ?? input.file_path : undefined;
  if (typeof path !== 'string' || !path.endsWith('SKILL.md')) return false;
  const target = real(isAbsolute(path) ? path : resolve(typeof cwd === 'string' ? cwd : '.', path));
  return skillFiles.some(file => real(file) === target);
}

// Adds the named tools to the active set when they are registered; never removes a tool.
export function activate(pi, names) {
  if (typeof pi?.getActiveTools !== 'function' || typeof pi?.setActiveTools !== 'function') return false;
  try {
    const active = new Set(pi.getActiveTools());
    const registered = typeof pi.getAllTools === 'function' ? new Set(pi.getAllTools().map(tool => tool.name)) : new Set(names);
    const missing = names.filter(name => registered.has(name) && !active.has(name));
    if (!missing.length) return false;
    pi.setActiveTools([...active, ...missing]);
    return true;
  } catch {
    // Runtime actions are unavailable in loader-only harnesses; deferred tools remain callable.
    return false;
  }
}
