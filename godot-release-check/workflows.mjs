import { compareVersions, normalizeTested, normalizeVersion, releaseName, versionLine } from "./releases.mjs";

// Finds and updates the Godot versions of GitHub Actions workflows without a YAML round trip, so
// comments, quoting and formatting stay untouched. A version is set by a `godot-version` key, as a
// matrix list (`godot-version: ['4.7', '4.7.1']`), a matrix `include` entry or a step input
// (`godot-version: '4.8'`), or by a `godot-versions` JSON list passed to a reusable workflow
// (`godot-versions: '["4.5.1", "4.6.2"]'`). Its status comes from a `godot-status` or `godot-status-version` key of
// the same mapping, and is stable without one. Expressions such as `${{ inputs.godot-version }}`
// and commented out lines are ignored. Lines are replaced, only the `include` entry of a
// prerelease is removed once the release is moved to the stable list of its matrix, and added for
// a new prerelease in the workflows configured to test prereleases.

const KEY = /^(\s*)(-\s+)?([\w-]+):(\s*)(.*)$/;
const VERSION = /^\d+(\.\d+)+$/;
const STATUS = /^[a-z]+\d*$/;

function isComment(line) {
  return line.trim().startsWith("#");
}

function keyColumn(line) {
  const match = /^(\s*)(-\s+)?/.exec(line);
  return { column: match[1].length + (match[2]?.length ?? 0), dash: Boolean(match[2]) };
}

function unquote(text) {
  const quote = text[0];
  return (quote === "'" || quote === '"') && text.endsWith(quote) && text.length > 1 ? { value: text.slice(1, -1), quote } : { value: text, quote: "" };
}

// Splits a key line into the text before the value, the value and a trailing comment.
function parseKey(line) {
  const match = KEY.exec(line);
  if (!match || isComment(line)) {
    return null;
  }
  const rest = match[5];
  const commentAt = rest.search(/\s+#/);
  const raw = commentAt === -1 ? rest : rest.slice(0, commentAt);
  const value = raw.trim();
  return {
    key: match[3],
    prefix: line.slice(0, line.length - rest.length),
    value,
    suffix: rest.slice(value.length + rest.indexOf(value)),
  };
}

// A list is a YAML flow sequence (`['4.7', '4.7.1']`) or a quoted JSON list passed to a reusable
// workflow (`'["4.5.1", "4.6.2"]'`), which keeps its outer quotes.
function parseValue(value) {
  if (!value || value.includes("${{")) {
    return null;
  }
  const outer = unquote(value);
  const list = outer.quote && outer.value.startsWith("[") ? outer.value : value;
  if (list.startsWith("[") && list.endsWith("]")) {
    const items = list.slice(1, -1).split(",").map((item) => item.trim()).filter(Boolean).map(unquote);
    if (items.length === 0) {
      return null;
    }
    const separator = /,\S/.test(list) ? "," : ", ";
    return { list: true, raw: items.map((item) => item.value), quote: items[0].quote, separator, outer: list === value ? "" : outer.quote };
  }
  return { list: false, raw: [outer.value], quote: outer.quote };
}

// The lines of the mapping that holds the key at `index`: same key column, until the mapping or
// its list item ends.
function mappingLines(lines, index, column) {
  const result = [];
  for (let j = index - 1; j >= 0 && !keyColumn(lines[index]).dash; j--) {
    if (!lines[j].trim() || isComment(lines[j])) {
      continue;
    }
    const position = keyColumn(lines[j]);
    if (position.column < column) {
      break;
    }
    if (position.column === column) {
      result.push(j);
      if (position.dash) {
        break;
      }
    }
  }
  for (let j = index + 1; j < lines.length; j++) {
    if (!lines[j].trim() || isComment(lines[j])) {
      continue;
    }
    const position = keyColumn(lines[j]);
    if (position.column < column || (position.column === column && position.dash)) {
      break;
    }
    if (position.column === column) {
      result.push(j);
    }
  }
  return result;
}

export function findVersions(content) {
  const lines = content.split("\n");
  const found = [];
  lines.forEach((line, index) => {
    const key = parseKey(line);
    if (key?.key !== "godot-version" && key?.key !== "godot-versions") {
      return;
    }
    const value = parseValue(key.value);
    if (!value || !value.raw.every((version) => VERSION.test(version))) {
      return;
    }
    let status = null;
    for (const j of mappingLines(lines, index, keyColumn(line).column)) {
      const candidate = parseKey(lines[j]);
      if (candidate?.key === "godot-status" || candidate?.key === "godot-status-version") {
        const parsed = parseValue(candidate.value);
        if (parsed && parsed.raw.every((entry) => STATUS.test(entry.toLowerCase()))) {
          status = { line: j, key: candidate, value: parsed };
        }
        break;
      }
    }
    found.push({
      line: index,
      key,
      value,
      versions: value.raw.map(normalizeVersion),
      statuses: status ? status.value.raw.map((entry) => entry.toLowerCase()) : ["stable"],
      status,
    });
  });
  return found;
}

export function testedVersions(files) {
  return normalizeTested(
    files.flatMap((file) =>
      findVersions(file.content).flatMap((entry) => entry.versions.flatMap((version) => entry.statuses.map((status) => ({ version, status })))),
    ),
  );
}

function renderValue(value, items) {
  const quoted = items.map((item) => `${value.quote}${item}${value.quote}`);
  return value.list ? `${value.outer}[${quoted.join(value.separator)}]${value.outer}` : quoted[0];
}

function indentOf(line) {
  return /^\s*/.exec(line)[0].length;
}

function isBlank(line) {
  return !line.trim() || isComment(line);
}

function isStableList(entry) {
  return entry.value.list && entry.statuses.length === 1 && entry.statuses[0] === "stable";
}

// The last line that belongs to the block of the key at `index`, comments are not counted.
function blockEnd(lines, index) {
  const indent = indentOf(lines[index]);
  let end = index;
  for (let j = index + 1; j < lines.length; j++) {
    if (isBlank(lines[j])) {
      continue;
    }
    if (indentOf(lines[j]) <= indent) {
      break;
    }
    end = j;
  }
  return end;
}

// The key lines of the matrix that holds the key at `index`, in file order.
function matrixLines(lines, index) {
  return [index, ...mappingLines(lines, index, keyColumn(lines[index]).column)].sort((a, b) => a - b);
}

// The `include` list item of the entry at `index`: its lines, its keys and the `include` key, or
// null when the entry is no `include` item.
function includeItem(lines, index) {
  const column = keyColumn(lines[index]).column;
  const start = keyColumn(lines[index]).dash ? index : mappingLines(lines, index, column).find((j) => keyColumn(lines[j]).dash);
  if (start === undefined) {
    return null;
  }
  const dashIndent = indentOf(lines[start]);
  let include = start - 1;
  while (include >= 0 && (isBlank(lines[include]) || indentOf(lines[include]) >= dashIndent)) {
    include--;
  }
  const key = include >= 0 ? parseKey(lines[include]) : null;
  if (key?.key !== "include" || key.value) {
    return null;
  }
  // A comment right above the item describes it, unless it is a commented out key.
  let first = start;
  while (first - 1 > include && isComment(lines[first - 1]) && indentOf(lines[first - 1]) === dashIndent && !/^\s*#\s*-?\s*[\w-]+:/.test(lines[first - 1])) {
    first--;
  }
  return { first, start, end: blockEnd(lines, start), dashIndent, include, keys: [start, ...mappingLines(lines, start, column)] };
}

// Moves a released prerelease from its `include` item to the stable list of the same matrix. The
// item is only removed when it holds no more than the matrix gives every combination: its other
// keys must repeat a matrix value that has a single entry, such as `dotnet-version: 'net10.0'`.
function promoteInclude(state, entry, target) {
  const { lines } = state;
  const item = includeItem(lines, entry.line);
  if (!item) {
    return false;
  }
  const matrix = matrixLines(lines, item.include);
  const list = state.entries.find((other) => other.key.key === "godot-version" && isStableList(other) && matrix.includes(other.line));
  if (!list) {
    return false;
  }
  const dimensions = new Map(
    matrix
      .map((j) => parseKey(lines[j]))
      .filter(Boolean)
      .map((key) => [key.key, parseValue(key.value)]),
  );
  const plain = item.keys.every((j) => {
    const key = parseKey(lines[j]);
    if (key?.key === "godot-version" || key?.key === "godot-status" || key?.key === "godot-status-version") {
      return true;
    }
    const own = key ? parseValue(key.value) : null;
    const dimension = key ? dimensions.get(key.key) : null;
    return Boolean(own && !own.list && dimension?.list && dimension.raw.length === 1 && dimension.raw[0] === own.raw[0]);
  });
  if (!plain) {
    return false;
  }
  if (!list.current.some((raw) => normalizeVersion(raw) === target.version)) {
    list.current = [...list.current, target.version].sort((a, b) => compareVersions(normalizeVersion(a), normalizeVersion(b)));
    list.dirty = true;
  }
  entry.removed = true;
  for (let j = item.first; j <= item.end; j++) {
    state.removed.add(j);
  }
  const includeIndent = indentOf(lines[item.include]);
  const others = [];
  for (let j = item.include + 1; j < lines.length && (isBlank(lines[j]) || indentOf(lines[j]) > includeIndent); j++) {
    if (!isBlank(lines[j]) && keyColumn(lines[j]).dash && indentOf(lines[j]) === item.dashIndent && !state.removed.has(j)) {
      others.push(j);
    }
  }
  if (others.length === 0) {
    state.removed.add(item.include);
  }
  return true;
}

// Adds an `include` item for a new prerelease to every matrix of the file with a stable
// `godot-version` list and a `godot-status` list. The item repeats the matrix values that have a
// single entry, such as `dotnet-version: 'net10.0'`, as an `include` item that sets a new version
// gets no value of the other matrix keys.
function addInclude(state, target) {
  const { lines } = state;
  let added = false;
  for (const list of state.entries.filter((entry) => entry.key.key === "godot-version" && isStableList(entry) && entry.status?.key.key === "godot-status")) {
    const keys = matrixLines(lines, list.line).map((j) => ({ j, key: parseKey(lines[j]) })).filter((entry) => entry.key);
    const includes = keys.filter((entry) => entry.key.key === "include");
    if (includes.some((entry) => entry.key.value)) {
      continue;
    }
    const versionQuote = list.value.quote;
    const statusQuote = list.status.value.quote;
    const fields = keys.flatMap(({ key }) => {
      if (key.key === "godot-version") {
        return [`godot-version: ${versionQuote}${target.version}${versionQuote}`];
      }
      if (key.key === "godot-status") {
        return [`godot-status: ${statusQuote}${target.status}${statusQuote}`];
      }
      const value = parseValue(key.value);
      return value?.list && value.raw.length === 1 ? [`${key.key}: ${value.quote}${value.raw[0]}${value.quote}`] : [];
    });
    const matrixIndent = indentOf(lines[list.line]);
    const block = [];
    let at;
    let dashIndent = matrixIndent + 2;
    let column = matrixIndent + 4;
    if (includes.length > 0) {
      const include = includes[0].j;
      state.removed.delete(include);
      at = blockEnd(lines, include);
      for (let j = include + 1; j <= at; j++) {
        if (!isBlank(lines[j]) && keyColumn(lines[j]).dash) {
          dashIndent = indentOf(lines[j]);
          column = keyColumn(lines[j]).column;
          break;
        }
      }
    } else {
      at = Math.max(...keys.map(({ j }) => blockEnd(lines, j)));
      block.push(`${" ".repeat(matrixIndent)}include:`);
    }
    block.push(`${" ".repeat(dashIndent)}- ${fields[0]}`, ...fields.slice(1).map((field) => `${" ".repeat(column)}${field}`));
    state.inserted.set(at, [...(state.inserted.get(at) ?? []), ...block]);
    added = true;
  }
  return added;
}

// Applies the planned updates to the workflow files. An update that has no place to go, such as a
// new version line in a repository without a stable matrix list, is returned as manual. An update
// that only adds a release next to a kept base release that has no place to go, such as a step input
// with `4.7`, is returned as skipped, as the base release is tested on purpose.
// A released prerelease moves from its `include` item to the stable list of its matrix, and a new
// prerelease gets an `include` item in the files listed in `prerelease`.
export function applyUpdates(files, updates, { prerelease = [] } = {}) {
  const states = files.map((file) => {
    const lines = file.content.split("\n");
    const entries = findVersions(file.content).map((entry) => ({ ...entry, current: entry.value.raw.slice(), currentStatus: entry.status?.value.raw[0] }));
    return { file, lines, entries, removed: new Set(), inserted: new Map() };
  });
  const applied = [];
  const manual = [];
  const skipped = [];
  for (const update of updates) {
    const target = update.release;
    const replaced = new Set(update.replaced.map(releaseName));
    let used = false;
    for (const state of states) {
      for (const entry of state.entries.filter((item) => !item.removed)) {
        const stableList = isStableList(entry);
        if (stableList) {
          if (target.status !== "stable") {
            continue;
          }
          const keep = entry.current.filter((raw) => !replaced.has(`${normalizeVersion(raw)}-stable`));
          const hasLine = entry.current.some((raw) => versionLine(normalizeVersion(raw)) === versionLine(target.version));
          if (keep.length === entry.current.length && !update.newLine && !hasLine) {
            continue;
          }
          if (!keep.some((raw) => normalizeVersion(raw) === target.version)) {
            keep.push(target.version);
          }
          entry.current = keep.sort((a, b) => compareVersions(normalizeVersion(a), normalizeVersion(b)));
          entry.dirty = true;
          used = true;
        } else if (!entry.value.list && replaced.has(`${normalizeVersion(entry.current[0])}-${(entry.currentStatus ?? "stable").toLowerCase()}`)) {
          if (!entry.status && target.status !== "stable") {
            continue;
          }
          if (target.status === "stable" && promoteInclude(state, entry, target)) {
            used = true;
            continue;
          }
          entry.current = [target.version];
          if (entry.status) {
            entry.currentStatus = target.status;
          }
          entry.dirty = true;
          used = true;
        }
      }
    }
    if (!used && target.status !== "stable") {
      for (const state of states.filter((item) => prerelease.includes(item.file.path))) {
        used = addInclude(state, target) || used;
      }
    }
    if (used) {
      applied.push(update);
    } else if (update.newLine || update.replaced.length > 0) {
      manual.push(update);
    } else {
      skipped.push(update);
    }
  }
  const changed = [];
  for (const { file, lines, entries, removed, inserted } of states) {
    for (const entry of entries.filter((item) => item.dirty && !item.removed)) {
      lines[entry.line] = `${entry.key.prefix}${renderValue(entry.value, entry.current)}${entry.key.suffix}`;
      if (entry.status && !entry.status.value.list) {
        lines[entry.status.line] = `${entry.status.key.prefix}${renderValue(entry.status.value, [entry.currentStatus])}${entry.status.key.suffix}`;
      }
    }
    const content = lines.flatMap((line, index) => [...(removed.has(index) ? [] : [line]), ...(inserted.get(index) ?? [])]).join("\n");
    if (content !== file.content) {
      changed.push({ path: file.path, content });
    }
  }
  return { changed, applied, manual, skipped };
}

export function changedLines(before, after) {
  const old = before.split("\n");
  return after
    .split("\n")
    .flatMap((line, index) => (line === old[index] ? [] : [`${index + 1}: - ${old[index].trim()}`, `${index + 1}: + ${line.trim()}`]));
}
