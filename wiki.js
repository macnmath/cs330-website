'use strict';

const mainTitle = 'Main page';
const pagesKey = 'middle-earth-wiki:pages';
const progressKey = 'middle-earth-wiki:progress';
const guestProgressCookie = 'middle_earth_guest_progress';
const books = [
  { id: 'hobbit', title: 'The Hobbit', chapters: 19 },
  { id: 'fellowship', title: 'The Fellowship of the Ring', chapters: 22, firstPart: 1, firstPartChapters: 12 },
  { id: 'two-towers', title: 'The Two Towers', chapters: 21, firstPart: 3, firstPartChapters: 11 },
  { id: 'return-of-the-king', title: 'The Return of the King', chapters: 19, firstPart: 5, firstPartChapters: 10 },
];
const visibilityLine = /^\s*<!--\s*visibility:\s*(\S+)\s*\/\s*(\S+)\s*-->\s*$/;
const searchStopWords = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'for', 'from', 'had', 'has', 'have',
  'he', 'her', 'his', 'how', 'i', 'in', 'into', 'is', 'it', 'its', 'of', 'on', 'or', 'she', 'that',
  'the', 'their', 'them', 'there', 'these', 'they', 'this', 'those', 'to', 'was', 'we', 'were', 'what',
  'when', 'where', 'which', 'who', 'will', 'with', 'you', 'your',
]);

const pageTitle = document.querySelector('#page-title');
const pageBody = document.querySelector('#page-body');
const pageTabs = document.querySelector('#page-tabs');
const pageBar = document.querySelector('#page-bar');
const siteLayout = document.querySelector('.site-layout');
const sidebar = document.querySelector('.sidebar');
const accountLink = document.querySelector('#account-link');
const accountPanel = document.querySelector('#account-panel');
const notice = document.querySelector('#notice');
const createPage = document.querySelector('#create-page');
const searchQuery = document.querySelector('#search-query');
const searchSuggestions = document.querySelector('#search-suggestions');
const progressPanel = document.querySelector('#reading-progress');
const progressStatus = document.querySelector('#progress-status');
const wikiRevealToggle = document.querySelector('#wiki-reveal-toggle');
const pageRevealButton = document.querySelector('#page-reveal');
const directoryRevealButton = document.querySelector('#directory-reveal');
const spoilerDialog = document.querySelector('#spoiler-dialog');
const skipWarningCheckbox = document.querySelector('#skip-spoiler-warnings');
const restoreWarningsButton = document.querySelector('#restore-spoiler-warnings');
const skipWarningsKey = 'middle-earth-wiki:skip-spoiler-warnings';
const drafts = new Map();
const revealedArticles = new Set();
const revealedPages = new Set();
let revealEntireWiki = false;
let revealDirectory = false;
let pendingReveal;
let skipWarnings = readStorage(skipWarningsKey, false) === true;
let savedMessage = '';
let pages = [];
let pageRequest = 0;
let loginHeading = 'Log in';
let readingAnswers = [];requestJson
let havePages = false;
let canEdit = false;
let browserImportButton;
let suggestedPages = [];
let activeSuggestion = -1;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function link(text, href, className) {
  const node = element('a', text, className);
  node.href = href;
  return node;
}

function readStorage(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

async function requestJson(path, entry) {
  const options = entry && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry),
  };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error);
    error.status = response.status;
    throw error;
  }
  return data;
}

function requestPages(entry) {
  return requestJson('/api/pages', entry);
}

// ----- Read-only fallback: build the page list from data.json -----
// Used when the wiki server isn't running (for example on GitHub Pages).
// Follows the same rules as import_data.py, so both produce the same pages.

let staticSite = false;
let staticPages;

function dataMilestone(book, chapter, where) {
  const index = books.findIndex(({ id }) => id === book);
  if (index < 0 || !Number.isInteger(chapter) || chapter < 1 || chapter > books[index].chapters) {
    throw new Error(`${where}: "${book}:${chapter}" is not a valid book and chapter`);
  }
  return { index, chapter, value: `${book}:${chapter}` };
}

// Where an item starts showing. A "spoiled" list uses its latest milestone in reading order.
function dataSpoilerPoint(item, where) {
  const points = [];
  if ('book_spoiled' in item || 'chapter_spoils' in item) points.push([item.book_spoiled, item.chapter_spoils]);
  for (const entry of item.spoiled ?? []) points.push([entry.book, entry.chapter]);
  const parsed = points.map(([book, chapter]) => dataMilestone(book, chapter, where));
  parsed.sort((a, b) => b.index - a.index || b.chapter - a.chapter);
  return parsed[0]?.value ?? null;
}

function checkDataRange(start, stop, where) {
  if (!start || !stop) return;
  const [startBook, first] = start.split(':');
  const [stopBook, last] = stop.split(':');
  if (startBook === stopBook && Number(first) >= Number(last)) {
    throw new Error(`${where}: stop point ${stop} must come after start point ${start}`);
  }
}

// Alternate paragraphs stop showing where the paragraph they stand in for starts.
function dataParagraphStops(article) {
  const name = article.article_title;
  const paragraphs = new Map();
  for (const section of article.sections) {
    for (const paragraph of section.paragraphs) {
      if (paragraph.id === undefined) continue;
      if (paragraphs.has(paragraph.id)) throw new Error(`${name}: more than one paragraph has id ${paragraph.id}`);
      paragraphs.set(paragraph.id, paragraph);
    }
  }
  const pairs = [];
  for (const [id, paragraph] of paragraphs) {
    if (paragraph.original !== undefined) pairs.push([paragraph.original, id]);
    for (const alternate of paragraph.alternates ?? []) pairs.push([id, alternate]);
  }
  const stops = new Map();
  for (const [originalId, alternateId] of pairs) {
    if (!paragraphs.has(originalId) || !paragraphs.has(alternateId)) {
      throw new Error(`${name}: paragraphs ${originalId} and ${alternateId} can't both be found`);
    }
    const start = dataSpoilerPoint(paragraphs.get(originalId), `${name}, paragraph ${originalId}`);
    if (!start) throw new Error(`${name}: paragraph ${originalId} is always visible, so its alternate would never show`);
    stops.set(alternateId, start);
  }
  return stops;
}

function dataArticleSource(article, titles) {
  const name = article.article_title;
  const stops = dataParagraphStops(article);
  const lines = [];
  for (const section of article.sections) {
    if ((section.section_title ?? '_') !== '_') lines.push(`== ${section.section_title} ==`, '');
    for (const paragraph of section.paragraphs) {
      const where = `${name}, paragraph ${paragraph.id ?? '(no id)'}`;
      const start = dataSpoilerPoint(paragraph, where) ?? 'always';
      const stop = stops.get(paragraph.id) ?? null;
      checkDataRange(start === 'always' ? null : start, stop, where);
      if (start !== 'always' || stop) lines.push(`<!-- visibility: ${start} / ${stop ?? 'never'} -->`);
      const text = paragraph.text.replace(/<a\s+link\s*=\s*(['"])(.*?)\1\s*>(.*?)<\/a>/gs, (_, quote, target, label) => {
        if (titles.has(target)) return `[[${titles.get(target)}|${label.trim()}]]`;
        console.warn(`${where}: no article has id "${target}", so "${label.trim()}" will be plain text`);
        return label.trim();
      });
      lines.push(text.replace(/\s+/g, ' ').trim(), '');
    }
  }
  return lines.join('\n').trim() + '\n';
}

function pagesFromData(articles) {
  if (!Array.isArray(articles)) throw new Error('data.json should contain a list of articles');
  const titles = new Map();
  for (const article of articles) {
    if (titles.has(article.id)) throw new Error(`more than one article has id "${article.id}"`);
    titles.set(article.id, cleanTitle(article.article_title));
  }
  const starts = new Map(articles.map((article) => [article.id, dataSpoilerPoint(article, article.article_title)]));

  // A spoiler-free article stops showing where its spoiler version starts.
  const pageStops = new Map();
  for (const article of articles) {
    const pairs = [];
    if (article['spoiler-alternate']) pairs.push([article['spoiler-alternate'], article.id]);
    if (article['spoiler-free-alternate']) pairs.push([article.id, article['spoiler-free-alternate']]);
    for (const [spoilerId, freeId] of pairs) {
      if (!titles.has(spoilerId) || !titles.has(freeId)) throw new Error(`alternate article of "${article.id}" doesn't exist`);
      if (starts.get(spoilerId)) pageStops.set(freeId, starts.get(spoilerId));
      else if (article.id === freeId) {
        console.warn(`${titles.get(spoilerId)} has no article-level spoiler point, so ${titles.get(freeId)} stays visible to every reader`);
      }
    }
  }

  return articles.map((article) => {
    const start = starts.get(article.id);
    const stop = pageStops.get(article.id) ?? null;
    checkDataRange(start, stop, article.article_title);
    return { title: titles.get(article.id), source: dataArticleSource(article, titles), revision: 0, start_at: start ?? 'always', stop_at: stop };
  });
}

async function loadStaticPages() {
  staticPages ??= fetch('data.json', { cache: 'no-cache' }).then((response) => {
    if (!response.ok) throw new Error(`data.json: ${response.status}`);
    return response.json();
  }).then(pagesFromData).catch((failure) => {
    staticPages = null; // try again on the next navigation
    throw failure;
  });
  return staticPages;
}

// Ask the wiki server first; if it isn't there, switch to read-only mode with data.json.
async function loadPages() {
  if (!staticSite) {
    try {
      return await requestPages();
    } catch (serverFailure) {
      if (serverFailure.status && serverFailure.status !== 404 && serverFailure.status !== 405) throw serverFailure;
    }
  }
  const latest = await loadStaticPages();
  if (!staticSite) {
    staticSite = true;
    accountLink.hidden = true;
    createPage.hidden = true;
  }
  return latest;
}

function cleanTitle(title) {
  return title.replace(/[_\s]+/g, ' ').trim();
}

function titleKey(title) {
  return cleanTitle(title).toLowerCase();
}

function findPage(pages, title) {
  return pages.find((page) => titleKey(page.title) === titleKey(title));
}

function pageHref(title, editing = false) {
  if (titleKey(title) === titleKey(mainTitle)) return editing ? '#edit' : '#home';
  const params = new URLSearchParams({ [editing ? 'edit' : 'page']: title });
  return '#' + params;
}

function newPageHref(title) {
  return '#' + new URLSearchParams({ new: title });
}

function readRoute() {
  const hash = location.hash.slice(1);
  const params = new URLSearchParams(hash);
  if (hash === 'pages') return { type: 'pages' };
  if (hash === 'manage') return { type: 'manage' };
  if (hash === 'login') return { type: 'login' };
  if (params.has('search')) return { type: 'search', query: params.get('search') };
  if (params.has('new')) return { type: 'new', title: cleanTitle(params.get('new')) };
  if (params.get('page')) return { type: 'page', title: cleanTitle(params.get('page')) };
  if (params.has('edit')) return { type: 'edit', title: cleanTitle(params.get('edit')) || mainTitle };
  return { type: 'page', title: mainTitle };
}

function reachedMilestone(milestone) {
  const [id, value] = milestone.split(':');
  const chapter = Number(value);
  const index = books.findIndex((book) => book.id === id);
  if (index < 0 || !Number.isInteger(chapter) || chapter < 1 || chapter > books[index].chapters) return false;
  const answer = readingAnswers[index];
  const completed = answer?.status === 'Finished' ? books[index].chapters :
    answer?.status === 'Started' ? answer.chapter ?? 0 : 0;
  return completed >= chapter;
}

function visibleAtProgress({ start_at = 'always', stop_at }) {
  const reachedAll = (milestones) => milestones.split(',').every(reachedMilestone);
  return revealEntireWiki ||
    ((start_at === 'always' || reachedAll(start_at)) && (!stop_at || !reachedAll(stop_at)));
}

function setReadingAnswers(answers) {
  readingAnswers = answers;
  refreshRevealView();
  if (document.activeElement === searchQuery) updateSearchSuggestions();
}

function appendInline(container, text, pages) {
  const tokens = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]|('{5}|'{3}|'{2})(.+?)\3(?!')/g;
  let offset = 0;

  for (const token of text.matchAll(tokens)) {
    container.append(text.slice(offset, token.index));
    const [raw, target, label, quotes, emphasized] = token;

    if (target && cleanTitle(target)) {
      const title = cleanTitle(target);
      const text = label || title;
      const page = findPage(pages, title);
      const exists = page || titleKey(title) === titleKey(mainTitle);

      if (!exists && !canEdit) {
        // Missing page, and readers can't create it
        container.append(text);
      } else {
        container.append(link(text, exists ? pageHref(title) : newPageHref(title), exists ? '' : 'missing-link'));
      }
    } else if (quotes) {
      const emphasis = element(quotes.length === 2 ? 'em' : 'strong');
      emphasis.append(quotes.length === 5 ? element('em', emphasized) : emphasized);
      container.append(emphasis);
    } else {
      container.append(raw);
    }

    offset = token.index + raw.length;
  }

  container.append(text.slice(offset));
}

function wikitextBlocks(lines) {
  const blocks = [];
  let current;
  let annotation;
  lines.forEach((line, index) => {
    if (/^\s*<!--\s*visibility:/.test(line)) {
      const rule = visibilityLine.exec(line);
      annotation = { index, start_at: rule?.[1] ?? '', stop_at: rule?.[2] === 'never' ? null : rule?.[2] };
      current = null;
      return;
    }
    if (!line.trim()) {
      current = null;
      return;
    }
    const heading = /^(={2,6})\s*(.+?)\s*\1\s*$/.exec(line);
    const bullet = /^([*#])\s+(.+)$/.exec(line);
    const tag = heading ? 'h' + heading[1].length : bullet ? (bullet[1] === '*' ? 'ul' : 'ol') : 'p';
    if (!current || current.tag !== tag || heading) {
      current = { tag, index, annotation, text: [] };
      blocks.push(current);
      annotation = null;
    }
    current.text.push(heading?.[2] ?? bullet?.[2] ?? line.trim());
  });
  return blocks;
}

function renderWikitext(source, pages, revealParagraphs = false) {
  console.log(source);
  console.log(pages);
  const wrapper = element('div', undefined, 'wikitext');
  for (const block of wikitextBlocks(source.split(/\r?\n/))) {
    if (!revealParagraphs && block.annotation && !visibleAtProgress(block.annotation)) continue;
    const node = element(block.tag);
    if (block.tag === 'ul' || block.tag === 'ol') {
      for (const text of block.text) {
        const item = element('li');
        appendInline(item, text, pages);
        if (item.textContent.trim() || item.querySelector('a')) node.append(item);
      }
      if (!node.childElementCount) continue;
    } else {
      console.log(block);
      appendInline(node, block.text.join(' '), pages);
      console.log(node);
      if (!node.textContent.trim() && !node.querySelector('a')) continue;
    }
    wrapper.append(node);
  }
  return wrapper;
}

function emptyState(title, description) {
  const state = element('section', undefined, 'empty-state');
  state.append(element('h2', title), element('p', description));
  return state;
}

function searchWords(text) {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function visibleArticleSegments(page) {
  const article = renderWikitext(page.source, pages);
  return Array.from(article.children).flatMap((block) => {
    if (block.localName === 'ul' || block.localName === 'ol') {
      return Array.from(block.children, (item) => item.textContent);
    }
    return [block.textContent];
  });
}

function searchMatcher(terms) {
  const prefixes = [...terms].filter((term) => term.length >= 3).sort((a, b) => b.length - a.length);
  return (word) => terms.has(word) ? word : prefixes.find((term) => word.startsWith(term));
}

function rankSearchResults(candidates, terms, matchTerm) {
  const scored = candidates.map((page) => {
    const titleMatches = new Set(searchWords(page.title).map(matchTerm).filter(Boolean)).size;
    const segments = visibleArticleSegments(page);
    const bodyMatches = segments.reduce((count, text) => count + searchWords(text).filter(matchTerm).length, 0);
    return { page, segments, titleMatches, bodyMatches, titleMajority: titleMatches > terms.size / 2 };
  }).filter(({ titleMatches, bodyMatches }) => titleMatches || bodyMatches);

  scored.sort((a, b) => Number(b.titleMajority) - Number(a.titleMajority) ||
    (a.titleMajority ? b.titleMatches - a.titleMatches : 0) ||
    b.bodyMatches - a.bodyMatches || b.titleMatches - a.titleMatches || a.page.title.localeCompare(b.page.title));
  return scored;
}

function matchedWords(text, matchTerm) {
  return Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+/gu), (match) => ({
    index: match.index,
    word: match[0],
    term: matchTerm(searchWords(match[0])[0] ?? ''),
  })).filter((match) => match.term);
}

function appendSearchMatches(container, text, matchTerm) {
  let offset = 0;
  for (const { index, word } of matchedWords(text, matchTerm)) {
    container.append(text.slice(offset, index), element('strong', word));
    offset = index + word.length;
  }
  container.append(text.slice(offset));
}

function searchExcerpt(segments, matchTerm) {
  let best;
  for (const segment of segments) {
    const text = segment.replace(/\s+/g, ' ').trim();
    const hits = matchedWords(text, matchTerm);
    if (!hits.length) continue;
    const coverage = new Set(hits.map((hit) => hit.term)).size;
    if (!best || coverage > best.coverage) best = { text, hit: hits[0], coverage };
  }
  if (!best) return '';

  const { text, hit } = best;
  const afterMatch = hit.index + hit.word.length;
  const leftSpace = text.indexOf(' ', Math.max(0, hit.index - 45));
  const rightSpace = text.lastIndexOf(' ', afterMatch + 110);
  const start = hit.index > 45 ? (leftSpace >= 0 ? Math.min(hit.index, leftSpace + 1) : hit.index) : 0;
  const end = text.length > afterMatch + 110 ? Math.max(afterMatch, rightSpace) : text.length;
  return (start ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
}

function renderListing(entries, query, editing = false) {
  const searching = query !== undefined;
  const candidates = entries.filter((page) => editing || titleKey(page.title) !== titleKey(mainTitle));
  const terms = new Set(searchWords(query ?? '').filter((word) => !searchStopWords.has(word)));
  if (searching && !terms.size) {
    pageBody.append(emptyState('No search terms', 'Try a name or a more specific word.'));
    return;
  }
  const matchTerm = searchMatcher(terms);
  const matches = searching ? rankSearchResults(candidates, terms, matchTerm) :
    candidates.sort((a, b) => a.title.localeCompare(b.title)).map((page) => ({ page }));

  if (!matches.length) {
    if (searching) {
      pageBody.append(emptyState('No matching pages', canEdit ? 'Try different words or create a new page.' : 'Try different words.'));
      createPage.href = newPageHref(query.trim());
    } else {
      pageBody.append(emptyState('No articles available', canEdit ? 'You can create a new page from here.' : 'Pages at your reading level will appear here.'));
    }
    return;
  }

  const list = element('ul', undefined, searching ? 'article-list search-results' : 'article-list');
  for (const { page, segments, bodyMatches } of matches) {
    const item = element('li');
    item.append(link(page.title, pageHref(page.title, editing), searching ? 'search-result-title' : undefined));
    if (bodyMatches) {
      const excerpt = element('p', undefined, 'search-excerpt');
      appendSearchMatches(excerpt, searchExcerpt(segments, matchTerm), matchTerm);
      item.append(excerpt);
    }
    list.append(item);
  }
  pageBody.append(list);
}

function renderTabs(title, editing) {
  if (staticSite) return; // no editor in the read-only version
  for (const [label, edit] of [['Read', false], ['Edit', true]]) {
    const tab = link(label, pageHref(title, edit), 'tab');
    if (editing === edit) tab.setAttribute('aria-current', 'page');
    pageTabs.append(tab);
  }
}

function visibilityFields(legend, range, onChange) {
  const group = element('fieldset', undefined, 'visibility-fields');
  group.append(element('legend', legend));

  function milestoneSelect(label, defaultLabel, defaultValue, selected) {
    const field = element('label', label);
    const select = element('select', undefined, 'field');
    const option = element('option', defaultLabel);
    option.value = defaultValue;
    select.append(option);
    for (const book of books) {
      const chapters = element('optgroup');
      chapters.label = book.title;
      for (let chapter = 1; chapter <= book.chapters; chapter++) {
        const chapterOption = element('option', `${book.title} · ${chapterLabel(book, chapter)}`);
        chapterOption.value = `${book.id}:${chapter}`;
        chapters.append(chapterOption);
      }
      select.append(chapters);
    }
    select.value = selected;
    field.append(select);
    group.append(field);
    return select;
  }

  const start = milestoneSelect('Start showing at (required)', 'Before any reading', 'always', range.start_at);
  if (range.start_at === '') {
    const prompt = element('option', 'Choose a start point');
    prompt.value = '';
    prompt.disabled = true;
    start.prepend(prompt);
    start.value = '';
  }
  start.required = true;
  const stop = milestoneSelect('Stop showing at (optional)', 'No stop point', '', range.stop_at ?? '');
  function values() { return { start_at: start.value, stop_at: stop.value || null }; }
  function validate() {
    const [startBook, first] = start.value.split(':');
    const [stopBook, last] = stop.value.split(':');
    stop.setCustomValidity(startBook === stopBook && Number(first) >= Number(last) ?
      'Choose a stop chapter after the start chapter.' : '');
  }
  group.addEventListener('change', () => {
    validate();
    onChange(values());
  });
  validate();
  return { group, values };
}

function renderEditor(route, page, pageEntries) {
  const creating = route.type === 'new';
  const key = creating ? 'new:' + titleKey(route.title) : 'edit:' + titleKey(route.title);
  const draft = drafts.get(key) ?? {
    title: page?.title ?? route.title,
    source: page?.source ?? '',
    revision: page?.revision ?? 0,
    start_at: page?.start_at ?? (creating ? '' : 'always'),
    stop_at: page?.stop_at ?? null,
  };
  const form = element('form', undefined, 'editor');
  let titleInput;

  if (creating) {
    const label = element('label', 'Page title');
    label.htmlFor = 'editor-title';
    titleInput = element('input', undefined, 'field');
    titleInput.id = label.htmlFor;
    titleInput.required = true;
    titleInput.maxLength = 120;
    titleInput.value = draft.title;
    form.append(label, titleInput);
  }

  const label = element('label', 'Wikitext');
  label.htmlFor = 'editor-source';
  const source = element('textarea', undefined, 'field');
  source.id = label.htmlFor;
  source.value = draft.source;
  source.rows = 12;
  source.maxLength = 100_000;
  source.required = creating;

  const help = element('p', undefined, 'syntax-help');
  help.id = 'syntax-help';
  help.append('Use ', element('code', '== Heading =='), ', ', element('code', "'''bold'''"), ', ',
    element('code', "''italic''"), ', ', element('code', '* bullet'), ', ',
    element('code', '# numbered item'), ', and ', element('code', '[[Page title|link text]]'), '.');
  source.setAttribute('aria-describedby', help.id);

  const pageVisibility = visibilityFields('Page visibility', draft, () => {
    rememberDraft();
    if (activeTab === 1) updatePreview();
  });
  const paragraphRules = element('div', undefined, 'paragraph-rules');

  function rememberDraft() {
    drafts.set(key, { ...draft, ...pageVisibility.values(), title: titleInput?.value ?? draft.title, source: source.value });
    error.hidden = true;
  }

  function updateParagraphRules() {
    const blocks = wikitextBlocks(source.value.split('\n'));
    paragraphRules.replaceChildren();
    if (!blocks.length) paragraphRules.append(element('p', 'Add wikitext before setting paragraph visibility.', 'syntax-help'));
    blocks.forEach((block, index) => {
      const kind = block.tag === 'p' ? 'Paragraph' : block.tag.startsWith('h') ? 'Heading' : 'List';
      const excerpt = block.text.join(' ');
      const text = excerpt.length > 60 ? excerpt.slice(0, 57) + '…' : excerpt;
      const fields = visibilityFields(`${kind} · ${text}`, block.annotation ?? { start_at: 'always' }, (range) => {
        const lines = source.value.split('\n');
        const { annotation, index: startLine } = wikitextBlocks(lines)[index];
        const rule = range.start_at === 'always' && !range.stop_at ? '' :
          `<!-- visibility: ${range.start_at} / ${range.stop_at ?? 'never'} -->`;
        if (rule || annotation) lines.splice(annotation?.index ?? startLine, annotation ? 1 : 0, rule);
        source.value = lines.join('\n');
        rememberDraft();
      });
      paragraphRules.append(fields.group);
    });
  }

  const actions = element('div', undefined, 'editor-actions');
  const save = element('button', 'Save page', 'button primary');
  save.type = 'submit';
  const cancel = link('Cancel', creating ? '#home' : pageHref(route.title), 'button');
  actions.append(save, cancel);
  if (page && titleKey(page.title) !== titleKey(mainTitle)) {
    const remove = element('button', 'Delete article', 'button delete-button');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      confirmDeletion({
        title: `Delete “${page.title}”?`,
        detail: 'This permanently removes the article and its content from the wiki.',
        actionLabel: 'Delete article',
        async onConfirm() {
          await requestJson('/api/delete-page', { title: page.title, revision: draft.revision });
          drafts.delete(key);
          pages = pages.filter((entry) => titleKey(entry.title) !== titleKey(page.title));
          revealedArticles.delete(titleKey(page.title));
          revealedPages.delete(titleKey(page.title));
          if (form.isConnected) {
            savedMessage = 'Article deleted.';
            location.hash = '#manage';
          } else {
            await refreshPages();
          }
        },
      });
    });
    actions.append(remove);
  }

  const error = element('p', undefined, 'error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const wikitextPanel = element('div', undefined, 'editor-wikitext');
  wikitextPanel.append(label, help, source);
  const preview = element('section', undefined, 'preview');
  preview.tabIndex = 0;
  const tabRow = element('div', undefined, 'editor-tabs');
  tabRow.setAttribute('role', 'tablist');
  tabRow.setAttribute('aria-label', 'Article editor');
  let activeTab = 0;
  const editorTabs = [
    ['Wikitext', wikitextPanel], ['Preview', preview], ['Paragraph visibility', paragraphRules],
  ].map(([name, panel], index) => {
    const tab = element('button', name, 'tab');
    tab.type = 'button';
    tab.id = `editor-tab-${index}`;
    panel.id = `editor-panel-${index}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    tab.addEventListener('click', () => selectTab(index));
    tabRow.append(tab);
    return { tab, panel };
  });

  function selectTab(index) {
    activeTab = index;
    for (const [position, { tab, panel }] of editorTabs.entries()) {
      const selected = position === index;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panel.hidden = !selected;
    }
    if (index === 1) updatePreview();
  }

  tabRow.addEventListener('keydown', (event) => {
    const last = editorTabs.length - 1;
    const index = {
      ArrowLeft: activeTab === 0 ? last : activeTab - 1,
      ArrowRight: activeTab === last ? 0 : activeTab + 1,
      Home: 0,
      End: last,
    }[event.key];
    if (index === undefined) return;
    event.preventDefault();
    selectTab(index);
    editorTabs[index].tab.focus();
  });

  selectTab(0);
  form.append(pageVisibility.group, tabRow, wikitextPanel, preview, paragraphRules, actions, error);
  pageBody.append(form);
  updateParagraphRules();

  form.addEventListener('input', () => {
    rememberDraft();
  });
  source.addEventListener('input', updateParagraphRules);

  function updatePreview() {
    const readingView = visibleAtProgress(pageVisibility.values());
    preview.replaceChildren(element('h2', 'Preview at your reading progress'), readingView
      ? renderWikitext(source.value, pageEntries)
      : element('p', 'This page is hidden at your current reading progress.'));
  }

  form.addEventListener('invalid', (event) => {
    const firstInvalid = Array.from(form.elements).find((field) => field.willValidate && !field.validity.valid);
    if (event.target !== firstInvalid) return;
    const tab = editorTabs.findIndex(({ panel }) => panel.contains(firstInvalid));
    if (tab >= 0 && tab !== activeTab) selectTab(tab);
  }, true);

  cancel.addEventListener('click', () => drafts.delete(key));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const title = creating ? cleanTitle(titleInput.value) : draft.title;
    if (creating && (!title || !source.value.trim())) {
      error.textContent = 'Enter a page title and some wikitext.';
      error.hidden = false;
      if (title) selectTab(0);
      (!title ? titleInput : source).focus();
      return;
    }
    if (creating && (titleKey(title) === titleKey(mainTitle) || findPage(pageEntries, title))) {
      error.textContent = 'That title is already in use.';
      error.hidden = false;
      titleInput.focus();
      return;
    }

    const entry = { title, source: source.value, revision: draft.revision, ...pageVisibility.values() };
    save.disabled = true;
    source.readOnly = true;
    for (const field of form.querySelectorAll('fieldset')) field.disabled = true;
    if (titleInput) titleInput.readOnly = true;
    try {
      await requestPages(entry);
    } catch (failure) {
      const conflict = creating ? 'That title is already in use.' :
        'A newer edit was saved. Copy your changes, then cancel and reopen the editor to merge them.';
      error.textContent = failure.status === 409 ? conflict :
        (failure.status ? failure.message : 'Couldn’t reach the wiki server. Your edits are still in the editor.');
      error.hidden = false;
      return;
    } finally {
      save.disabled = false;
      source.readOnly = false;
      for (const field of form.querySelectorAll('fieldset')) field.disabled = false;
      if (titleInput) titleInput.readOnly = false;
    }

    drafts.delete(key);
    if (form.isConnected) {
      savedMessage = 'Page saved.';
      location.hash = pageHref(title);
    }
  });
}

function setPageHeading(heading) {
  document.title = heading + ' | Middle-earth Wiki';
  pageTitle.textContent = heading;
}

function render() {
  const route = readRoute();
  const main = route.title && titleKey(route.title) === titleKey(mainTitle);
  const page = route.title && findPage(pages, route.title);
  const title = page?.title || (main ? mainTitle : route.title);
  const pageKey = title ? titleKey(title) : null;
  const editing = route.type === 'edit';
  const isPage = route.type === 'page' || editing;
  const login = route.type === 'login';
  const needsEditor = !canEdit && ['new', 'edit', 'manage'].includes(route.type);
  const pageVisible = !page || visibleAtProgress(page) || revealedArticles.has(pageKey);
  const showEditTabs = editing && (main || page) && pageVisible;
  const hiddenPage = route.type === 'page' && !pageVisible;
  const isDirectory = route.type === 'pages';
  const availablePages = pages.filter(visibleAtProgress);
  const revealParagraphs = revealedPages.has(pageKey);
  const heading = needsEditor && !showEditTabs ? 'Editor access required' : ({
    new: 'Create page',
    pages: 'All pages',
    manage: 'Edit all pages',
    search: 'Search results',
    login: loginHeading,
  }[route.type] || (hiddenPage ? 'Page unavailable' : title));

  for (const item of document.querySelectorAll('[data-nav]')) {
    const active = item.dataset.nav === 'home' ? isPage && main : ['pages', 'manage'].includes(route.type);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }

  setPageHeading(heading);
  siteLayout.classList.toggle('account-layout', login);
  sidebar.hidden = pageBar.hidden = pageBody.hidden = login;
  accountPanel.hidden = !login;
  if (login) accountLink.setAttribute('aria-current', 'page');
  else {
    accountLink.removeAttribute('aria-current');
    document.querySelector('#account-password').value = '';
  }
  pageTabs.replaceChildren();
  pageBody.replaceChildren();
  notice.textContent = savedMessage;
  notice.hidden = !savedMessage;
  savedMessage = '';
  createPage.hidden = !canEdit || login || editing || route.type === 'new' || Boolean(hiddenPage);
  createPage.href = '#new';
  pageRevealButton.hidden = route.type !== 'page' || !(main || page) || Boolean(hiddenPage);
  pageRevealButton.disabled = revealEntireWiki;
  pageRevealButton.textContent = revealEntireWiki ? 'Showing everything on this page' :
    revealParagraphs ? 'Restore spoiler filters' : 'Show me everything on this page';
  directoryRevealButton.hidden = !isDirectory;
  directoryRevealButton.disabled = revealEntireWiki;
  directoryRevealButton.textContent = revealEntireWiki ? 'Showing all pages' :
    revealDirectory ? 'Restore spoiler filters' : 'Show all pages';
  if (login) return;
  if (route.type === 'search' && document.activeElement !== searchQuery) searchQuery.value = route.query;

  if (needsEditor) {
    if (showEditTabs) renderTabs(title, true);
    pageBody.append(element('p', staticSite ? 'Editing is only available when the wiki runs on its server.' :
      'Your account must be an editor to edit articles'));
  } else if (route.type === 'new') {
    renderEditor(route, null, pages);
  } else if (hiddenPage) {
    const state = emptyState('Outside your reading progress', 'This page is unavailable at your current reading progress.');
    const reveal = element('button', 'Show me anyway', 'button');
    reveal.type = 'button';
    reveal.addEventListener('click', () => {
      confirmSpoilerReveal(() => {
        const restoreFocus = reveal.isConnected;
        revealedArticles.add(pageKey);
        refreshRevealView();
        if (restoreFocus) content.focus();
      });
    });
    state.append(reveal);
    pageBody.append(state);
  } else if (!isPage) {
    if (canEdit && ['pages', 'manage'].includes(route.type)) {
      for (const [label, target] of [['All pages', 'pages'], ['Edit all pages', 'manage']]) {
        const tab = link(label, '#' + target, 'tab');
        if (route.type === target) tab.setAttribute('aria-current', 'page');
        pageTabs.append(tab);
      }
    }
    if (route.type === 'search' && route.query.trim()) {
      pageBody.append(element('p', 'Results for “' + route.query.trim() + '”'));
    }
    const editingDirectory = route.type === 'manage';
    const listAll = editingDirectory || (isDirectory && revealDirectory);
    renderListing(listAll ? pages : availablePages, route.query, editingDirectory);
  } else if (main || page) {
    renderTabs(title, editing);
    if (editing) {
      renderEditor({ ...route, title }, page, pages);
    } else if (page?.source.trim()) {
      pageBody.append(renderWikitext(page.source, pages, revealParagraphs));
    } else if (main && availablePages.some((item) => titleKey(item.title) !== titleKey(mainTitle))) {
      renderListing(availablePages);
    } else if (main) {
      pageBody.append(emptyState('No articles available', canEdit ? 'Select Create page or Edit to get started.' : 'Browse All pages to find articles at your reading level.'));
    } else {
      pageBody.append(element('p', 'This page is empty.'));
    }
  } else {
    createPage.href = newPageHref(title);
    pageBody.append(emptyState('Page unavailable', canEdit ? 'Select Create page to write it.' : 'Browse All pages to find available articles.'));
  }
}

function readGuestCookie() {
  try {
    const prefix = guestProgressCookie + '=';
    const cookie = document.cookie.split('; ').find((entry) => entry.startsWith(prefix));
    if (cookie) {
      const answers = JSON.parse(decodeURIComponent(cookie.slice(prefix.length)));
      if (Array.isArray(answers)) return answers;
    }
  } catch {
    // Fall back to browser storage if cookies are unavailable.
  }
  return null;
}

function loadQuizAnswers() {
  const cookieAnswers = readGuestCookie();
  if (cookieAnswers) return cookieAnswers;
  const saved = readStorage(progressKey, {});
  if (Array.isArray(saved.answers)) return saved.answers;

  // Convert legacy chapter fields into book rows.
  const last = books.findLastIndex(({ id }) => Number.isInteger(saved[id]));
  return books.slice(0, last + 1).map(({ id, chapters }) => {
    const chapter = Number.isInteger(saved[id]) ? Math.max(0, Math.min(chapters, saved[id])) : 0;
    const status = chapter === chapters ? 'Finished' : chapter > 0 ? 'Started' : 'None';
    return { status, chapter };
  });
}

function chapterLabel(book, chapter) {
  if (chapter === 0) return 'No chapter finished';
  if (!book.firstPart) return `Chapter ${chapter}`;
  const secondPart = chapter > book.firstPartChapters;
  const part = book.firstPart + Number(secondPart);
  const number = secondPart ? chapter - book.firstPartChapters : chapter;
  return `Book ${part}, Chapter ${number}`;
}

function storeGuestProgress(answers) {
  let cookieSaved = false;
  if (location.protocol !== 'file:') {
    const value = JSON.stringify(answers);
    try {
      document.cookie = `${guestProgressCookie}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Strict`;
      cookieSaved = JSON.stringify(readGuestCookie()) === value;
    } catch {
      // Local storage can still save progress.
    }
  }
  try {
    localStorage.setItem(progressKey, JSON.stringify({ answers }));
    return true;
  } catch {
    return cookieSaved;
  }
}

function saveGuestProgress(answers) {
  progressStatus.textContent = storeGuestProgress(answers) ? '' : 'This browser could not save your progress.';
}

function setupProgress(save) {
  const fields = document.querySelector('#progress-fields');
  const bookChoices = document.querySelector('#quiz-books');
  const collapse = document.querySelector('#collapse-quiz');
  const restart = document.querySelector('#restart-quiz');
  let answers = loadQuizAnswers();

  function saveAnswer(index, update) {
    while (answers.length <= index) answers.push({ status: 'None', chapter: 0 });
    answers[index] = { ...answers[index], ...update };
    sync();
    setReadingAnswers(answers);
    save(answers);
  }

  const steps = books.map((book, index) => {
    const group = element('fieldset', undefined, 'quiz-question');
    const sliderFrame = element('div', undefined, 'quiz-slider-frame');
    const slider = element('input', undefined, 'quiz-slider');
    const value = element('output', undefined, 'quiz-chapter-value');
    const endpoints = [['start', 0], ['end', book.chapters]].map(([side, chapter]) => {
      const target = element('span', undefined, `quiz-slider-end quiz-slider-end-${side}`);
      target.setAttribute('aria-hidden', 'true');
      return { target, chapter };
    });
    slider.type = 'range';
    slider.id = book.id + '-chapter';
    slider.min = '0';
    slider.max = String(book.chapters);
    slider.setAttribute('aria-label', `Last chapter finished in ${book.title}`);
    function statusAtChapter(chapter) {
      return chapter === 0 ? 'None' : chapter === book.chapters ? 'Finished' : 'Started';
    }
    function showChapter() {
      const chapter = slider.valueAsNumber;
      value.value = chapter === book.chapters ? 'All chapters finished' : chapterLabel(book, chapter);
      slider.setAttribute('aria-valuetext', value.value);
    }
    function commitChapter(chapter) {
      saveAnswer(index, { status: statusAtChapter(chapter), chapter });
    }
    function endpointAt(event) {
      return endpoints.find(({ target }) => {
        const box = target.getBoundingClientRect();
        const radius = box.width / 2;
        return Math.hypot(event.clientX - box.left - radius, event.clientY - box.top - radius) <= radius;
      });
    }
    function highlightEndpoint(endpoint) {
      for (const edge of endpoints) edge.target.toggleAttribute('data-hovered', edge === endpoint);
    }
    slider.addEventListener('input', showChapter);
    slider.addEventListener('change', () => commitChapter(slider.valueAsNumber));
    sliderFrame.addEventListener('pointermove', (event) => {
      highlightEndpoint(event.pointerType === 'touch' ? null : endpointAt(event));
    });
    sliderFrame.addEventListener('pointerleave', () => highlightEndpoint(null));
    sliderFrame.addEventListener('click', (event) => {
      if (event.target === slider) return;
      const endpoint = endpointAt(event);
      if (endpoint) {
        commitChapter(endpoint.chapter);
        slider.focus();
      }
    });
    value.setAttribute('for', slider.id);
    sliderFrame.append(slider, ...endpoints.map(({ target }) => target));
    group.append(element('legend', book.title), sliderFrame, value);
    bookChoices.append(group);
    return { slider, showChapter };
  });

  function sync() {
    for (const [index, step] of steps.entries()) {
      const answer = answers[index] ?? {};
      const status = answer.status ?? 'None';
      step.slider.value = status === 'Finished' ? books[index].chapters : status === 'Started' ? answer.chapter ?? 0 : 0;
      step.showChapter();
    }
    restart.hidden = steps.every(({ slider }) => slider.valueAsNumber === 0);
  }

  collapse.addEventListener('click', () => {
    progressPanel.open = false;
    progressPanel.querySelector('summary').focus();
  });
  restart.addEventListener('click', () => {
    answers = [];
    sync();
    setReadingAnswers(answers);
    save(answers);
    steps[0].slider.focus();
  });
  sync();
  progressPanel.open = matchMedia('(min-width: 781px)').matches;
  return {
    setAnswers(next) {
      answers = next.map((answer) => ({ ...answer }));
      sync();
      setReadingAnswers(answers);
    },
    setBusy(busy) {
      fields.inert = busy;
      restart.disabled = busy;
    },
  };
}

function setupAccount(quiz) {
  const form = document.querySelector('#account-form');
  const identity = document.querySelector('#account-identity');
  const editorSetting = document.querySelector('#editor-setting');
  const editorToggle = document.querySelector('#editor-toggle');
  const username = document.querySelector('#account-username');
  const password = document.querySelector('#account-password');
  const submit = document.querySelector('#account-submit');
  const mode = document.querySelector('#account-mode');
  const logout = document.querySelector('#account-logout');
  const deleteAccount = document.querySelector('#delete-account');
  const status = document.querySelector('#account-status');
  const retry = document.querySelector('#retry-progress');
  let account;
  let registering = false;
  let pending;
  let saving;
  let importingGuest;
  let returnAfterLogin = '#home';

  accountLink.addEventListener('click', () => {
    if (readRoute().type !== 'login') returnAfterLogin = location.hash || '#home';
  });

  function updateHeading() {
    loginHeading = account ? 'Account' : submit.textContent;
    if (readRoute().type === 'login') setPageHeading(loginHeading);
  }

  function updateEditorAccess() {
    const changed = canEdit !== Boolean(account?.editor);
    canEdit = Boolean(account?.editor);
    editorSetting.hidden = !account;
    editorToggle.checked = canEdit;
    if (browserImportButton) browserImportButton.hidden = !canEdit;
    if (changed && havePages && readRoute().type !== 'login') render();
  }

  function showAccount(next) {
    account = next;
    pending = null;
    importingGuest = null;
    retry.hidden = true;
    accountLink.textContent = account?.username ?? 'Log in';
    accountLink.title = account ? `Logged in as ${account.username}` : '';
    identity.hidden = !account;
    identity.textContent = account ? `Logged in as ${account.username}.` : '';
    form.hidden = Boolean(account);
    logout.hidden = !account;
    deleteAccount.hidden = !account;
    quiz.setAnswers(account?.answers ?? loadQuizAnswers());
    progressStatus.textContent = '';
    updateHeading();
    updateEditorAccess();
  }

  async function loadAccount(next) {
    showAccount(next);
    if (next?.revision !== 0) return;
    const guest = loadQuizAnswers();
    if (!guest.length) return;
    importingGuest = JSON.stringify(guest);
    quiz.setAnswers(guest);
    save(guest);
    await saving;
  }

  async function writeProgress() {
    while (pending) {
      const answers = pending;
      pending = null;
      try {
        const saved = await requestJson('/api/progress', { username: account.username, revision: account.revision, answers });
        account = { ...account, ...saved };
      } catch (failure) {
        pending ??= answers;
        progressStatus.textContent = failure.status ? failure.message : 'Couldn’t save your progress. Try again.';
        retry.hidden = failure.status === 401 || failure.status === 409;
        return false;
      }
    }
    if (importingGuest && JSON.stringify(loadQuizAnswers()) === importingGuest) storeGuestProgress([]);
    progressStatus.textContent = importingGuest ? 'Browser progress imported.' : 'Progress saved to your account.';
    importingGuest = null;
    return true;
  }

  function flushProgress() {
    if (!saving && pending) {
      retry.hidden = true;
      saving = writeProgress().finally(() => { saving = null; });
    }
    return saving;
  }

  function save(answers) {
    if (!account) {
      saveGuestProgress(answers);
      return;
    }
    pending = answers.map((answer) => ({ ...answer }));
    flushProgress();
  }

  function setMode(create) {
    registering = create;
    submit.textContent = create ? 'Create account' : 'Log in';
    mode.textContent = create ? 'Back to log in' : 'Create an account';
    password.autocomplete = create ? 'new-password' : 'current-password';
    password.minLength = create ? 8 : 0;
    password.value = '';
    status.textContent = create ? 'Use at least 8 characters for your password.' : '';
    updateHeading();
  }

  mode.addEventListener('click', () => setMode(!registering));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = mode.disabled = true;
    quiz.setBusy(true);
    try {
      const next = await requestJson(registering ? '/api/register' : '/api/login', {
        username: username.value, password: password.value,
      });
      form.reset();
      setMode(false);
      await loadAccount(next);
      if (readRoute().type === 'login') location.hash = returnAfterLogin;
    } catch (failure) {
      status.textContent = failure.status ? failure.message : 'Couldn’t reach the wiki server.';
    } finally {
      submit.disabled = mode.disabled = false;
      quiz.setBusy(false);
    }
  });

  logout.addEventListener('click', async () => {
    logout.disabled = true;
    editorToggle.disabled = true;
    quiz.setBusy(true);
    try {
      const saved = await flushProgress();
      await requestJson('/api/logout', {});
      showAccount(null);
      status.textContent = saved === false ? 'Logged out. Some account progress could not be saved.' : 'Logged out.';
      username.focus();
    } catch {
      status.textContent = 'Couldn’t log out. Try again.';
    } finally {
      logout.disabled = false;
      editorToggle.disabled = false;
      quiz.setBusy(false);
    }
  });

  deleteAccount.addEventListener('click', () => {
    if (!account) return;
    const deletingUser = account.username;
    confirmDeletion({
      title: 'Delete your account?',
      detail: 'This permanently deletes your account and saved reading progress. Wiki articles remain available.',
      actionLabel: 'Delete account',
      requirePassword: true,
      async onConfirm(currentPassword) {
        await saving;
        await requestJson('/api/delete-account', { username: deletingUser, password: currentPassword });
        showAccount(null);
        status.textContent = 'Account deleted.';
      },
    });
  });

  editorToggle.addEventListener('change', async () => {
    editorToggle.disabled = logout.disabled = true;
    try {
      const result = await requestJson('/api/editor', { username: account.username, editor: editorToggle.checked });
      account.editor = result.editor;
      status.textContent = account.editor ? 'Editor mode is on.' : 'Editor mode is off.';
    } catch (failure) {
      status.textContent = failure.status ? failure.message : 'Couldn’t save editor mode. Try again.';
    } finally {
      updateEditorAccess();
      editorToggle.disabled = logout.disabled = false;
    }
  });

  retry.addEventListener('click', flushProgress);
  window.addEventListener('storage', (event) => {
    if (event.key !== progressKey && event.key !== null) return;
    if (!account) quiz.setAnswers(loadQuizAnswers());
  });

  quiz.setBusy(true);
  requestJson('/api/account').then(loadAccount).catch(() => {
    showAccount(null);
    status.textContent = 'Couldn’t load account details.';
  }).finally(() => {
    accountLink.hidden = staticSite;
    quiz.setBusy(false);
  });
  return save;
}

function setupBrowserImport() {
  const legacy = readStorage(pagesKey, []);
  if (!Array.isArray(legacy) || !legacy.length) return;
  const button = element('button', 'Import browser edits', 'button');
  browserImportButton = button;
  button.hidden = !canEdit;
  button.type = 'button';
  const status = element('p', undefined, 'syntax-help');
  status.setAttribute('role', 'status');
  progressPanel.after(button, status);

  button.addEventListener('click', async () => {
    button.disabled = true;
    let imported = 0;
    let skipped = 0;
    try {
      for (const entry of legacy) {
        try {
          await requestPages({ ...entry, revision: 0 });
          imported++;
        } catch (failure) {
          if (failure.status !== 409) throw failure;
          skipped++;
        }
      }
      status.textContent = `Imported ${imported}. Skipped ${skipped} existing pages.`;
    } catch {
      status.textContent = `Imported ${imported} before the import stopped. Browser copies are still available.`;
    } finally {
      button.disabled = false;
      if (!document.querySelector('.editor')) await refreshPages();
    }
  });
}

function clearSearchSuggestions() {
  suggestedPages = [];
  activeSuggestion = -1;
  searchSuggestions.replaceChildren();
  searchSuggestions.hidden = true;
  searchQuery.setAttribute('aria-expanded', 'false');
  searchQuery.removeAttribute('aria-activedescendant');
}

function selectSearchSuggestion(page) {
  searchQuery.value = page.title;
  clearSearchSuggestions();
  location.hash = pageHref(page.title);
}

function suggestionMilestone(page) {
  const [bookId, chapter] = (page.start_at ?? 'always').split(':');
  const book = books.find(({ id }) => id === bookId);
  return book ? `${book.title} · ${chapterLabel(book, Number(chapter))}` : 'Before any reading';
}

function updateSearchSuggestions() {
  clearSearchSuggestions();
  const words = searchWords(searchQuery.value);
  const important = words.filter((word) => !searchStopWords.has(word));
  const terms = important.length ? important : words;
  if (!terms.length) return;

  const phrase = words.join(' ');
  suggestedPages = pages.filter((page) => titleKey(page.title) !== titleKey(mainTitle) && visibleAtProgress(page))
    .map((page) => ({ page, titleWords: searchWords(page.title) }))
    .filter(({ titleWords }) => terms.every((term) => titleWords.some((word) => word.startsWith(term))))
    .sort((a, b) => {
      const priority = ({ titleWords }) => {
        const title = titleWords.join(' ');
        return title === phrase ? 2 : title.startsWith(phrase) ? 1 : 0;
      };
      return priority(b) - priority(a) || a.page.title.localeCompare(b.page.title);
    }).slice(0, 6).map(({ page }) => page);
  if (!suggestedPages.length) return;

  suggestedPages.forEach((page, index) => {
    const option = element('li');
    option.append(element('strong', page.title, 'suggestion-title'),
      element('span', suggestionMilestone(page), 'suggestion-milestone'));
    option.id = 'search-option-' + index;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    option.addEventListener('mousedown', (event) => event.preventDefault());
    option.addEventListener('click', () => selectSearchSuggestion(page));
    searchSuggestions.append(option);
  });
  searchSuggestions.hidden = false;
  searchQuery.setAttribute('aria-expanded', 'true');
}

searchQuery.addEventListener('input', updateSearchSuggestions);
searchQuery.addEventListener('focus', updateSearchSuggestions);
searchQuery.addEventListener('blur', clearSearchSuggestions);
searchQuery.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && activeSuggestion !== -1) {
    event.preventDefault();
    selectSearchSuggestion(suggestedPages[activeSuggestion]);
    return;
  }
  if (event.key === 'Escape' && !searchSuggestions.hidden) {
    event.preventDefault();
    clearSearchSuggestions();
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  if (searchSuggestions.hidden) updateSearchSuggestions();
  if (!suggestedPages.length) return;

  event.preventDefault();
  const last = suggestedPages.length - 1;
  activeSuggestion = event.key === 'ArrowDown' ? (activeSuggestion + 1) % suggestedPages.length :
    (activeSuggestion <= 0 ? last : activeSuggestion - 1);
  const options = searchSuggestions.children;
  for (const [index, option] of Array.from(options).entries()) {
    option.setAttribute('aria-selected', String(index === activeSuggestion));
  }
  searchQuery.setAttribute('aria-activedescendant', options[activeSuggestion].id);
});

document.querySelector('#search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = searchQuery.value.trim();
  clearSearchSuggestions();
  if (query) location.hash = new URLSearchParams({ search: query }).toString();
});

function showWarningPreference() {
  restoreWarningsButton.hidden = !skipWarnings || location.protocol === 'file:';
}

const deletionDialog = document.querySelector('#deletion-dialog');
const deletionForm = document.querySelector('#deletion-form');
const deletionError = document.querySelector('#deletion-error');
const deletionPassword = document.querySelector('#deletion-password');
const deletionCancel = document.querySelector('#deletion-cancel');
const deletionSubmit = document.querySelector('#deletion-submit');
let pendingDeletion;

function confirmDeletion(options) {
  if (deletionDialog.open) return;
  pendingDeletion = options;
  document.querySelector('#deletion-title').textContent = options.title;
  document.querySelector('#deletion-detail').textContent = options.detail;
  document.querySelector('#deletion-password-field').hidden = !options.requirePassword;
  deletionPassword.required = Boolean(options.requirePassword);
  deletionPassword.value = '';
  deletionSubmit.textContent = options.actionLabel;
  deletionError.hidden = true;
  deletionDialog.showModal();
}

deletionCancel.addEventListener('click', () => deletionDialog.close());
deletionDialog.addEventListener('cancel', (event) => {
  if (deletionSubmit.disabled) event.preventDefault();
});
deletionDialog.addEventListener('close', () => {
  if (deletionDialog.open) return;
  pendingDeletion = null;
  deletionPassword.value = '';
});

deletionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!pendingDeletion || deletionSubmit.disabled) return;
  deletionSubmit.disabled = deletionCancel.disabled = true;
  deletionPassword.readOnly = true;
  deletionError.hidden = true;
  try {
    await pendingDeletion.onConfirm(deletionPassword.value);
    deletionDialog.close();
  } catch (failure) {
    deletionError.textContent = failure.status ? failure.message : 'Couldn’t reach the wiki server. Try again.';
    deletionError.hidden = false;
  } finally {
    deletionSubmit.disabled = deletionCancel.disabled = false;
    deletionPassword.readOnly = false;
  }
});

function setWarningPreference(skip) {
  skipWarnings = skip;
  try {
    localStorage.setItem(skipWarningsKey, JSON.stringify(skip));
  } catch {
    // Keep the preference in this tab if browser storage is unavailable.
  }
  showWarningPreference();
}

function confirmSpoilerReveal(onProceed) {
  if (spoilerDialog.open) return;
  if (skipWarnings) {
    onProceed();
    return;
  }
  pendingReveal = onProceed;
  skipWarningCheckbox.checked = false;
  spoilerDialog.returnValue = '';
  spoilerDialog.showModal();
}

function refreshRevealView() {
  const { type } = readRoute();
  if (havePages && (['page', 'pages', 'search'].includes(type) || (type === 'edit' && !canEdit))) render();
}

spoilerDialog.addEventListener('close', () => {
  const onProceed = pendingReveal;
  pendingReveal = null;
  if (spoilerDialog.returnValue !== 'proceed' || !onProceed) return;
  if (skipWarningCheckbox.checked) setWarningPreference(true);
  onProceed();
});

restoreWarningsButton.addEventListener('click', () => {
  setWarningPreference(false);
  wikiRevealToggle.focus();
});

window.addEventListener('storage', (event) => {
  if (event.key !== skipWarningsKey && event.key !== null) return;
  skipWarnings = readStorage(skipWarningsKey, false) === true;
  showWarningPreference();
});

wikiRevealToggle.addEventListener('change', () => {
  if (!wikiRevealToggle.checked) {
    revealEntireWiki = false;
    refreshRevealView();
    return;
  }
  wikiRevealToggle.checked = false;
  confirmSpoilerReveal(() => {
    revealEntireWiki = true;
    wikiRevealToggle.checked = true;
    refreshRevealView();
  });
});

pageRevealButton.addEventListener('click', () => {
  const route = readRoute();
  if (route.type !== 'page' || pageRevealButton.hidden || revealEntireWiki) return;
  const key = titleKey(route.title);
  if (revealedPages.delete(key)) {
    render();
    return;
  }
  confirmSpoilerReveal(() => {
    revealedPages.add(key);
    refreshRevealView();
  });
});

directoryRevealButton.addEventListener('click', () => {
  if (readRoute().type !== 'pages' || revealEntireWiki) return;
  if (revealDirectory) {
    revealDirectory = false;
    refreshRevealView();
    return;
  }
  confirmSpoilerReveal(() => {
    revealDirectory = true;
    refreshRevealView();
  });
});

const content = document.querySelector('#content');
document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  content.focus();
});

async function refreshPages(focus = false) {
  if (location.protocol === 'file:') return;
  const request = ++pageRequest;
  if (readRoute().type === 'login') {
    render();
    if (focus) content.focus();
    return;
  }
  if (!accountPanel.hidden) render();
  try {

    const latest = await loadPages();
    if (request !== pageRequest) return;
    pages = latest;
    havePages = true;
    render();
    if (document.activeElement === searchQuery) updateSearchSuggestions();
    if (focus) content.focus();
  } catch {
    if (request !== pageRequest) return;
    notice.textContent = 'The version that you are viewing has the edit features disabled, as the server is not running';
    notice.hidden = false;
  }
}

window.addEventListener('hashchange', () => {
  refreshPages(true);
});

let saveQuiz = saveGuestProgress;
const quiz = setupProgress((answers) => saveQuiz(answers));
if (location.protocol === 'file:') {
  const message = element('p', 'This file was opened directly. Open the local wiki server to read and edit pages.');
  const serverLink = link('Open the wiki', 'http://127.0.0.1:8000/', 'button primary');
  pageBody.replaceChildren(message, serverLink);
  createPage.hidden = true;
  document.querySelector('#search-form').hidden = true;
} else {
  document.querySelector('#spoiler-setting').hidden = false;
  showWarningPreference();
  saveQuiz = setupAccount(quiz);
  setupBrowserImport();
  refreshPages();
}
