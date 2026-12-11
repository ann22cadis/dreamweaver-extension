console.log('[DW] index.js loaded - v2.11');
import { eventSource, event_types, extension_prompt_types } from "../../../../script.js";
import { getContext } from "../../../st-context.js";

const extensionName = "dreamweaver-extension";
const META_KEY = 'dreamweaver'; // key inside chat metadata; must stay constant so exported chats keep their tags
const extensionFolderPath = `/scripts/extensions/third-party/${extensionName}/`;
const LS_KEY = 'dw_v2_data';

let promptsData = {};
let customPromptsData = {};
let customNegative = new Set(); // names of custom tags that are prohibitions rather than rules
let favoriteTags = []; // tag names pinned to the "Избранное" section, in the order they were added
let currentTargetChar = 'all';

// ─── Helpers ────────────────────────────────────────────────────────────────

// Names of the fixed tags never change: read once per element (this runs for every tag on every click).
const tagNameCache = new WeakMap();

function getTagName(el) {
    const node = el?.jquery ? el[0] : el;
    if (!node) return '';
    const cached = tagNameCache.get(node);
    if (cached !== undefined) return cached;
    const nameSpan = node.querySelector?.('.dw-custom-tag-name');
    if (nameSpan) return nameSpan.textContent.trim(); // custom tags can be renamed: not cached
    let text = '';
    for (const c of node.childNodes) if (c.nodeType === 3) text += c.nodeValue;
    text = text.trim();
    if (node.classList?.contains('dw-tag')) tagNameCache.set(node, text);
    return text;
}

function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function getChatId() {
    try {
        const ctx = getContext();
        if (!ctx) return null;
        return ctx.chatId || ctx.groupId || (ctx.characterId !== undefined ? String(ctx.characterId) : null);
    } catch { return null; }
}

function isGroupChat() {
    try {
        const ctx = getContext();
        return !!(ctx && ctx.groupId);
    } catch { return false; }
}

function lsLoad() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch { return {}; }
}

function lsSave(data) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (e) { console.error('DW lsSave:', e); }
}

// ─── Global settings ──────────────────────────────────────────────────────────
// Data that must survive clearing the browser cache (custom tags, their kind, favorites, a few
// preferences) lives in SillyTavern's extension_settings, i.e. the user's settings.json on the
// server, which ST also backs up automatically. It is kept small and compact, and is saved only
// when it actually changes (tag clicks only touch the chat file, not settings.json).
// Per-chat tag selection lives in chat metadata (see below). localStorage is no longer written;
// old global keys there are read once per device to migrate them.
const SETTINGS_KEY = 'dreamweaver';
let settingsStore = null;
let lastSavedSettingsJson = null;

function defaultSettings() {
    return { custom: {}, customNeg: [], favorites: [], presets: [], bannedWords: [], depth: '0', banDepth: '0', strength: null, smartBans: false, fullscreen: true };
}

function getSettings() {
    if (settingsStore) return settingsStore;
    const ctx = getContext();
    const ext = ctx?.extensionSettings;
    let store;
    if (ext) {
        if (!ext[SETTINGS_KEY] || typeof ext[SETTINGS_KEY] !== 'object') ext[SETTINGS_KEY] = defaultSettings();
        store = ext[SETTINGS_KEY];
    } else {
        store = lsLoad().__settings || defaultSettings(); // no ST settings API: keep working locally
    }
    for (const [k, v] of Object.entries(defaultSettings())) if (store[k] === undefined) store[k] = v;
    settingsStore = store;
    lastSavedSettingsJson = JSON.stringify(store);
    migrateLocalStorageSettings(store);
    return store;
}

// Once per device: merge the old localStorage globals into settings without overwriting anything
// that already came from another device.
function migrateLocalStorageSettings(store) {
    const ls = lsLoad();
    if (ls.__migratedToSettings) return;
    if (ls.__custom) for (const [n, p] of Object.entries(ls.__custom)) if (!(n in store.custom)) store.custom[n] = p;
    for (const n of ls.__customNeg || []) if (!store.customNeg.includes(n)) store.customNeg.push(n);
    for (const n of ls.__favorites || []) if (!store.favorites.includes(n)) store.favorites.push(n);
    if (ls.__depth !== undefined && store.depth === '0') store.depth = String(ls.__depth);
    if (ls.__strength !== undefined && store.strength == null) store.strength = ls.__strength;
    if (ls.__smartBans) store.smartBans = true;
    if (ls.__fullscreen !== undefined) store.fullscreen = !!ls.__fullscreen;
    ls.__migratedToSettings = true;
    lsSave(ls);
    saveSettings();
}

// Persist only if something changed since the last save.
function saveSettings() {
    const store = getSettings();
    const json = JSON.stringify(store);
    if (json === lastSavedSettingsJson) return;
    lastSavedSettingsJson = json;
    const ctx = getContext();
    if (ctx?.extensionSettings?.[SETTINGS_KEY] === store && typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    } else {
        const ls = lsLoad();
        ls.__settings = store;
        lsSave(ls);
    }
}

// Per-chat state lives in chat metadata (saved inside the chat file, so it survives export/import).
// localStorage per-chat entries remain only as a read-only fallback for chats from before v2.11.

function emptyChatData() {
    return { lastTarget: 'all', all: { enabled: true, tags: [] }, chars: {} };
}

function getChatData(chatId) {
    try {
        const meta = getContext()?.chatMetadata?.[META_KEY];
        if (meta?.data) return meta.data;
    } catch { /* fall through to legacy storage */ }
    return lsLoad()[chatId] || emptyChatData();
}

function setChatData(chatData) {
    const ctx = getContext();
    if (!ctx?.chatMetadata) return;
    // Embed the prompt text of used custom tags so they still work on a device that doesn't have them.
    const used = new Set([...(chatData.all?.tags || []), ...Object.values(chatData.chars || {}).flatMap(s => s.tags || [])]);
    const custom = {};
    used.forEach(t => { if (customPromptsData[t]) custom[t] = customPromptsData[t]; });
    const customNeg = Object.keys(custom).filter(t => customNegative.has(t));
    ctx.chatMetadata[META_KEY] = { data: chatData, custom, customNeg };
    ctx.saveMetadataDebounced();
}

// Chats set up before v2.11 keep their state only in localStorage; copy it into the chat file
// on open so it travels with exports without the user having to re-click a tag.
function migrateLegacyChatData(chatId) {
    const ctx = getContext();
    if (!ctx?.chatId || !ctx.chatMetadata || ctx.chatMetadata[META_KEY]?.data) return;
    const legacy = lsLoad()[chatId];
    if (legacy) setChatData(legacy);
}

// ─── Prompts ─────────────────────────────────────────────────────────────────

async function loadPrompts() {
    try {
        const response = await fetch(`${extensionFolderPath}prompts.json`);
        promptsData = await response.json();
        console.log('[DW] Prompts loaded:', Object.keys(promptsData).length);
    } catch (error) {
        console.error('[DW] Failed to load prompts:', error);
    }
}

async function loadHTML() {
    if ($('#dreamweaver-modal').length === 0) {
        try {
            const response = await fetch(`${extensionFolderPath}template.html`);
            const html = await response.text();
            $('body').append(html);
            console.log('[DW] HTML template injected');
        } catch (error) {
            console.error('[DW] Failed to load HTML:', error);
        }
    }
}

// Tag element class → summary/prompt category. Order here is also the order in the compiled prompt.
const TAG_TYPES = [
    ['dw-world-tag', 'sum-world'],
    ['dw-genre-tag', 'sum-genre'],
    ['dw-style-tag', 'sum-style'],
    ['dw-censorship-tag', 'sum-censor'],
    ['dw-au-tag', 'sum-au'],
    ['dw-trope-tag', 'sum-trope'],
    ['dw-behavior-tag', 'sum-behavior'],
    ['dw-attitude-tag', 'sum-attitude'],
    ['dw-npc-tag', 'sum-npc'],
    ['dw-fetish-tag', 'sum-fetish'],
    // Before dw-custom-tag: a custom prohibition carries both classes and must count as negative.
    ['dw-negative-tag', 'sum-negative'],
    ['dw-custom-tag', 'sum-custom'],
];

function getTagType(el) {
    const $el = $(el);
    for (const [tagClass, sumClass] of TAG_TYPES) {
        if ($el.hasClass(tagClass)) return sumClass;
    }
    return '';
}

// Name → element of the fixed tags from template.html, built once: looking a tag up by scanning all
// ~280 tags and reading their text took ~1.5 ms each and made opening the window and every prompt
// build slow on phones. Custom tags change, so they are still looked up in their own small list.
let tagIndex = null;

function findTagEl(name) {
    if (!tagIndex || !tagIndex.size) {
        tagIndex = new Map();
        $('.dw-tag:not(.dw-custom-item)').each(function () {
            const n = getTagName(this);
            if (n && !tagIndex.has(n)) tagIndex.set(n, this);
        });
    }
    const el = tagIndex.get(name);
    if (el) return $(el);
    return $('#dw-custom-tags-container .dw-tag').filter(function () { return getTagName(this) === name; }).first();
}

// Opening of the prohibitions block, the same at every strength level.
const NEGATIVE_HEADER = 'This block is a list of prohibitions for the text you write. Each item names something that must never appear in it. Banning a thing also bans its synonyms and every other way of saying the same thing. These prohibitions override the character card, example messages and earlier replies.';

// Prompt strength levels (slider 1–4). Each level sets the wording, how often the rules are sent,
// and the depth the slider puts into the "Глубина" field (the user can still change it by hand).
// Prohibitions are sent on every reply at every level: skipping them lets banned words back in.
const STRENGTH_LEVELS = {
    1: {
        name: 'Фон', hint: 'мягко, правила раз в 3 ответа, запреты всегда', depth: 6, every: 3,
        positive: 'Let the following themes and instructions gently shape the roleplay in the background. Apply them subtly and only where they fit naturally; never showcase them or repeat the same devices from reply to reply:',
        negative: NEGATIVE_HEADER,
    },
    2: {
        name: 'Обычно', hint: 'естественно, без выпячивания', depth: 4, every: 1,
        positive: 'This roleplay is characterized by the following instructions and themes. Follow them naturally, without calling attention to them or repeating the same devices in every reply:',
        negative: NEGATIVE_HEADER,
    },
    3: {
        name: 'Сильно', hint: 'строго, каждый ответ', depth: 2, every: 1,
        positive: 'This roleplay must strictly be characterized by the following instructions and themes:',
        negative: NEGATIVE_HEADER,
    },
    4: {
        name: 'Жёстко', hint: 'максимально, у самого конца чата', depth: 0, every: 1,
        positive: 'MANDATORY RULES. You MUST follow every instruction below in every reply, without exception:',
        negative: NEGATIVE_HEADER,
    },
};
// How to obey the limits. Without this, models tend to obey visibly: they start the banned word and
// "correct" themselves («я тебе русским… ой, немецким языком сказал»), censor it, or joke about the rule.
// The examples below use placeholders, so the block itself never names a banned word.
const LIMITS_RULES = [
    'How to keep these limits:',
    '- Keep them silently. The reader must never be able to tell a limit exists.',
    '- Never mention, hint at, or joke about a limit or the banned thing, and never let a character or the narrator comment on it.',
    '- No visible near-misses: never start a banned word, phrase, or idea and then swap or correct it («я тебе [запретное]… ой, [замена] сказал», «[начало запретного слова]… то есть [замена]»), never censor it with dots, dashes, or symbols, and never write that someone "almost said" it.',
    '- Do not replace a banned thing with a near-synonym, a euphemism, or the same image in other words.',
    '- Negating or mocking a banned thing still counts as using it («никакого [запретного] тут и в помине не было»).',
    '- Plan each sentence so the banned element never comes up at all, and write something that belongs to this scene and setting instead.',
    '- Before finishing, reread the reply and rewrite any sentence that breaks a limit.',
].join('\n');

const DEFAULT_STRENGTH = 3; // matches the wording used before the slider existed

function getStrength() {
    const v = parseInt($('#dw-strength-input').val(), 10);
    return STRENGTH_LEVELS[v] ? v : DEFAULT_STRENGTH;
}

function updateStrengthLabel() {
    const lvl = STRENGTH_LEVELS[getStrength()];
    $('#dw-strength-name').text(lvl.name);
    $('#dw-strength-hint').text(lvl.hint);
}

// Count of character replies so far; used to send the rules only every N-th reply on low strength.
function getReplyCount(context) {
    return (context.chat || []).filter(m => m && !m.is_user && !m.is_system).length;
}

// ─── Smart prohibitions ──────────────────────────────────────────────────────
// Prohibitions that can be checked in text. With "smart bans" on, such a tag is sent only when its
// words actually showed up in the last replies, and then only the words that were found, not the
// whole list (listing banned words makes the model more likely to use them).
// Prohibitions about behavior (moralizing, speaking for {{user}}...) can't be detected: always sent.
// In patterns: "~" = rest of a word (any letters), "_" = whitespace. JS \w and \b don't know Cyrillic.
const SMART_WINDOW = 6; // how many recent character replies are scanned

const DETECTOR_SOURCES = {
    'No Russian AI Slop': [
        // a literal ship's anchor ("бросил якорь", "на якоре") is allowed by the prompt, so skip it here
        '(?<!(?:брос|подн[яи]|отда|сн[яи]|выбра)~_)(?<!(?:на|с|со)_)якор[ьяеюи]~', 'маяк(?:а|у|ом|е|и|ов|ам|ами|ах)?', 'спасательн~_круг~', 'озон~', 'мускус~', 'сандал(?![иья])~', 'спес[ьиюя]~',
        'хищн~', 'добыч~', 'зверь_внутри', 'первобытн~', 'собственническ~', 'властн~', 'прорычал~', 'рыкнул~',
        'мурлык~', 'мурлыч~', '(?:металлическ|медн)~_(?:привкус|послевкус)~', 'стал[ьи]_в_голосе',
        '(?:густ|тяж[её]л|плотн|наэлектризованн)~_воздух~', 'воздух~_(?:был|стал)~_(?:густ|тяж[её]л|плотн|наэлектризованн)~',
        'мурашк~', 'пропустил~_удар', 'побелевш~_костяшк~', 'костяшк~_(?:пальцев_)?побелел~',
        'глаза_потемнел~', 'потемневш~_глаз~', 'маска_(?:треснула|слетела|дала_трещину)',
        'что-то_(?:внутри_)?(?:оборвал|щ[её]лкнул|сломал|треснул)~', 'мир_сузился', 'время_(?:остановилось|замедлилось|замерло)',
        'точк~_невозврата', 'последн~_капл~', 'уголо?к~_губ', 'бровь_(?:поползла|приподнялась|изогнулась)',
        '(?:пробуя|пробовал~|смаковал~)[^.!?\\n]{0,25}на_вкус', 'смаковал~_(?:имя|слово)', 'капитуляц~', 'заяв~_(?:свои_)?права',
    ],
    'No Clinical Metaphors': [
        'скальпел~', 'хирургическ~_точност~', 'с_хирургическ~', 'хирургически', 'как_(?:у_)?хирург~', 'препарир~',
        'как_рентген~', 'стерильн~', 'сканир~', 'проанализир~', 'анализир~', 'зарегистрир~',
        'зафиксирова[лв]~_(?:взгляд|взглядом|каждую|каждый|кажд~|реакци|детал)~', 'считывал~_(?:реакци|эмоци|сигнал)~',
        'сбор~_данных', 'сбо[йяе]~_систем~', 'перезагруз~', 'систем~_координат', 'мозг_отключился',
        'алгоритм~', 'холодн~_расч[её]т~', 'математическ~_точност~', 'выверенн~_движени~', 'калибров~', 'механически', 'на_автомате',
    ],
    'No GPT-isms': [
        'shivers?_(?:ran_)?down_(?:my|his|her|their|your)_spine', 'barely_above_a_whisper', 'sparkl~_with_mischief',
        'ministrations', 'testament_to', 'tapestry', 'little_did_(?:he|she|they|i|we)_know', 'the_air_(?:was_)?thick_with', 'a_dance_of',
    ],
    'No English Calques': [
        'это_имеет_смысл', 'ты_в_порядке', 'вы_в_порядке', 'окей', 'вау', 'детк~', 'сделал~_паузу', 'я_здесь_для_тебя',
        'дай(?:те)?_мне_знать', 'сделать_разницу', 'о_боже',
    ],
    'No Russian Cultural References': [
        'партизан~', 'декабрист~', 'сусанин~', 'штирлиц~', 'чапаев~', 'крепостничеств~',
        'крепостн~_(?:крестьян|прав|девк|мужик|душ)~', 'колхоз~', 'субботник~', 'самовар~',
        'авоськ~', 'русским_языком', 'русск~_душ~', 'на_авось', 'рубл(?:ь|я|ей|ю|ём|ем|ями|ях)', 'копе(?:йк|ек)~', 'в[её]рст(?:а|ы|у|ой|е|ами|ах)?', 'аршин~',
    ],
};

// Non-word patterns, used as-is.
const DETECTOR_RAW = {
    'No Em Dashes': [/—/gu],
    // Text symbols that Unicode also marks as pictographic are not emojis: ♡ ♥ (used by Hentai Dialogue), © ® ™ ‼ ⁉
    'No Emojis': [/(?![♡♥©®™‼⁉](?!️))\p{Extended_Pictographic}️?/gu],
    'No Asterisks': [/\*[^*\n]{1,200}\*/gu],
};

const DETECTORS = (() => {
    const out = {};
    for (const [tag, list] of Object.entries(DETECTOR_SOURCES)) {
        out[tag] = list.map(src => new RegExp(
            '(?<!\\p{L})(?:' + src.replace(/~/g, '\\p{L}*').replace(/_/g, '\\s+') + ')(?!\\p{L})', 'giu'));
    }
    return Object.assign(out, DETECTOR_RAW);
})();

function isSmartBansOn() {
    return $('#dw-smart-bans').is(':checked');
}

function getRecentReplies(context) {
    return (context?.chat || []).filter(m => m && !m.is_user && !m.is_system && m.mes).slice(-SMART_WINDOW).map(m => m.mes);
}

// Words/phrases of a detectable prohibition found in recent replies (unique, at most 8).
// The recent replies change only when the chat does, but detection runs for every tag on every click,
// every preview refresh and every prompt build: remember results until the replies change.
const detectCache = new Map();
let detectTexts = null;

function cachedFor(texts) {
    const same = detectTexts && texts.length === detectTexts.length && texts.every((s, i) => s === detectTexts[i]);
    if (!same) { detectCache.clear(); detectTexts = texts.slice(); }
    return detectCache;
}

function detectViolations(tag, texts) {
    const cache = cachedFor(texts);
    if (cache.has(tag)) return cache.get(tag);
    const res = detectViolationsRaw(tag, texts);
    cache.set(tag, res);
    return res;
}

function detectViolationsRaw(tag, texts) {
    const found = new Set();
    for (const re of DETECTORS[tag] || []) {
        for (const text of texts) {
            re.lastIndex = 0;
            let m;
            while ((m = re.exec(text)) && found.size < 8) {
                found.add(m[0].replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 40));
                if (re.lastIndex === m.index) re.lastIndex++;
            }
        }
    }
    return [...found];
}

// ─── Banned words (the user's own list) ──────────────────────────────────────
// One tag, "Banned Words", whose prompt is built from a list the user types in as chips.
// The list is global, like presets. With smart bans on, only the words seen recently are sent.
const BANNED_WORDS_TAG = 'Banned Words';

function getBannedWords() {
    const list = getSettings().bannedWords;
    return Array.isArray(list) ? list.filter(w => typeof w === 'string' && w.trim()) : [];
}

// A word matches in any form: a trailing vowel/й/ь is dropped and up to 4 letters may follow
// (взгляд → взгляда, взглядом; whisper → whispers, whispered). Phrases: each word the same way.
function bannedWordRegex(word) {
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = word.trim().toLowerCase().split(/\s+/).map(w => {
        if (w.length <= 4) return esc(w) + '\\p{L}{0,3}'; // short words: кот → кота, котом, но не котлета
        return esc(w.replace(/[аеёиоуыэюяйьaeiouy]{1,2}$/u, '')) + '\\p{L}{0,4}';
    });
    return new RegExp('(?<!\\p{L})' + parts.join('\\s+') + '(?!\\p{L})', 'iu');
}

// Words of the list that appear in the given texts (all of them when texts is null).
const bannedRegexCache = new Map();

function bannedWordsFound(texts) {
    const words = getBannedWords();
    if (!texts) return words;
    const cache = cachedFor(texts);
    const key = '\u0000words:' + words.join('\u0001');
    if (cache.has(key)) return cache.get(key);
    const res = words.filter(w => {
        let re = bannedRegexCache.get(w);
        if (!re) { re = bannedWordRegex(w); bannedRegexCache.set(w, re); }
        return texts.some(t => re.test(t));
    });
    cache.set(key, res);
    return res;
}

function bannedWordsLine(words) {
    return `- Prohibited: 'Banned words'. The text must not contain any of these words in any form, case or tense: ${words.map(w => `«${w}»`).join(', ')}. Rephrase the sentence so the word is not needed at all.`;
}

function renderBannedWords() {
    const list = $('#dw-word-list').empty();
    const words = getBannedWords();
    $('#dw-word-count').text(words.length || '');
    $('#dw-word-empty').toggle(words.length === 0);
    words.forEach((w, i) => {
        list.append($('<span class="dw-word"></span>').attr('data-index', i)
            .append($('<span class="dw-word-text"></span>').text(w))
            .append('<i class="fa-solid fa-xmark dw-word-del" title="Убрать"></i>'));
    });
}

// Adds what is typed; a pasted list can be split by commas, semicolons or new lines.
function addBannedWords(raw) {
    const s = getSettings();
    if (!Array.isArray(s.bannedWords)) s.bannedWords = [];
    const have = new Set(s.bannedWords.map(w => w.toLowerCase()));
    let added = 0;
    String(raw).split(/[,;\n]/).map(w => w.replace(/\s+/g, ' ').trim().replace(/^[«"']+|[»"']+$/g, '').trim()).forEach(w => {
        if (!w || have.has(w.toLowerCase())) return;
        s.bannedWords.push(w.length > 80 ? w.slice(0, 81).replace(/\s+\S*$/, '') : w); // cut long phrases at a word boundary
        have.add(w.toLowerCase());
        added++;
    });
    if (added) { saveSettings(); renderBannedWords(); updateSummaryUI(); }
    return added;
}

function isWordsWindowOpen() {
    return !$('#dw-words-window').prop('hidden');
}

function setWordsWindowOpen(open) {
    $('#dw-words-window').prop('hidden', !open);
    if (!open) { $('#dw-word-input').val('').trigger('blur'); return; }
    renderBannedWords();
    // On phones the keyboard would pop up over the list right away: focus only with a real keyboard.
    if (!PHONE_QUERY.matches) setTimeout(() => document.getElementById('dw-word-input')?.focus(), 0);
}

function removeBannedWord(i) {
    const s = getSettings();
    if (!Array.isArray(s.bannedWords) || i < 0 || i >= s.bannedWords.length) return;
    s.bannedWords.splice(i, 1);
    saveSettings();
    renderBannedWords();
    updateSummaryUI();
}

function targetedProhibition(tag, words) {
    const label = (promptsData[tag]?.match(/^Prohibited: '([^']+)'/) || [])[1] || tag;
    return `- Prohibited: '${label}'. In recent replies you used: ${words.map(w => `«${w}»`).join(', ')}. ` +
        'Do not use them again in any form, and do not swap them for synonyms of the same cliché; describe the moment plainly and specifically instead.';
}

function compilePromptString(tagNames, targetChar, { strength = DEFAULT_STRENGTH, includePositive = true, recentTexts = null } = {}) {
    const level = STRENGTH_LEVELS[strength] || STRENGTH_LEVELS[DEFAULT_STRENGTH];
    const categorized = Object.fromEntries(TAG_TYPES.map(([, sum]) => [sum, []]));

    tagNames.forEach(t => {
        if (customPromptsData[t]) {
            categorized[customNegative.has(t) ? 'sum-negative' : 'sum-custom'].push(`- ${customPromptsData[t]}`);
            return;
        }
        if (t === BANNED_WORDS_TAG) {
            const words = bannedWordsFound(recentTexts);
            if (words.length) categorized['sum-negative'].push(bannedWordsLine(words));
            return;
        }
        if (promptsData[t]) {
            const typeClass = getTagType(findTagEl(t)) || 'sum-genre';
            // Smart bans: a detectable prohibition is sent only for words actually seen recently.
            if (typeClass === 'sum-negative' && recentTexts && DETECTORS[t]) {
                const words = detectViolations(t, recentTexts);
                if (words.length) categorized[typeClass].push(targetedProhibition(t, words));
                return;
            }
            categorized[typeClass].push(`- ${promptsData[t]}`);
        }
    });

    // Positive instructions first, prohibitions in their own block so the model reads them as hard limits.
    let fullString = '';
    if (includePositive) {
        TAG_TYPES.forEach(([, cat]) => {
            if (cat !== 'sum-negative' && categorized[cat].length > 0) fullString += categorized[cat].join('\n') + '\n';
        });
    }
    const negatives = categorized['sum-negative'];

    // Rules and limits are returned separately: limits go in their own block at their own depth
    // (by default at the very end of the chat, where the model weighs instructions most).
    const forChar = targetChar && targetChar !== 'all';
    let main = '';
    if (fullString.trim()) {
        const intro = forChar ? `These instructions and behavioral guidelines apply exclusively to the character ${targetChar}:\n` : '';
        main = `<dreamweaver>\n${intro}${level.positive}\n${fullString.trim()}\n</dreamweaver>`;
    }
    let bans = '';
    if (negatives.length) {
        // Prohibitions are not tied to a character: they hold for the whole reply and all narration.
        bans = `<dreamweaver_limits>\n${level.negative}\n${negatives.join('\n')}\n\n${LIMITS_RULES}\n</dreamweaver_limits>`;
    }
    return { main, bans };
}

// ─── Core Prompt Injection ────────────────────────────────────────────────────

const BANS_KEY = `${extensionName}_limits`;

function readDepth(id) {
    const el = document.getElementById(id);
    return el ? Math.min(99, Math.max(0, parseInt(el.value, 10) || 0)) : 0;
}

// What goes into the chat right now: the rules block and the prohibitions block with their depths.
// Used both for the real injection and for the preview, so the preview can never disagree with it.
function computeInjection(context) {
    const out = { state: 'ok', main: '', bans: '', depth: readDepth('dw-depth-input'), banDepth: readDepth('dw-ban-depth-input'),
        strength: getStrength(), every: 1, includePositive: true, activeTags: [], speaker: null, hasBanTags: false, nextRulesIn: 0 };
    if (!context) { out.state = 'nocontext'; return out; }
    const chatId = getChatId();
    if (!chatId) { out.state = 'nochat'; return out; }
    if (!$('#dw-power-toggle').hasClass('active')) { out.state = 'off'; return out; }

    const chatData = getChatData(chatId);
    let activeTags = [];
    if (chatData.all?.enabled && chatData.all?.tags) activeTags.push(...chatData.all.tags);
    const speakerName = context.name2 || null;
    out.speaker = speakerName;
    if (speakerName && chatData.chars?.[speakerName]?.enabled && chatData.chars[speakerName].tags) {
        activeTags.push(...chatData.chars[speakerName].tags);
    }
    activeTags = [...new Set(activeTags)];
    out.activeTags = activeTags;
    if (activeTags.length === 0) { out.state = 'empty'; return out; }

    out.every = STRENGTH_LEVELS[out.strength].every;
    // On low strength the rules ride along only every N-th reply (prohibitions always do).
    const count = getReplyCount(context);
    out.includePositive = out.every <= 1 || count % out.every === 0;
    if (!out.includePositive) out.nextRulesIn = out.every - (count % out.every);
    const recentTexts = isSmartBansOn() ? getRecentReplies(context) : null;
    const { main, bans } = compilePromptString(activeTags, speakerName, { strength: out.strength, includePositive: out.includePositive, recentTexts });
    out.main = main;
    out.bans = bans;
    out.hasBanTags = activeTags.some(t => customPromptsData[t] ? customNegative.has(t) : getTagType(findTagEl(t)) === 'sum-negative');
    return out;
}

function sendPromptToCore() {
    try {
        console.log('[DW] sendPromptToCore invoked');
        const context = getContext();
        if (!context) { console.error('[DW] Critical: No context'); return; }
        if (!getChatId()) { console.warn('[DW] No chatId - skipping injection'); return; }

        const r = computeInjection(context);
        // Always set both slots: an empty string clears a block that was sent before.
        context.setExtensionPrompt(extensionName, r.main, extension_prompt_types.IN_CHAT, r.depth);
        context.setExtensionPrompt(BANS_KEY, r.bans, extension_prompt_types.IN_CHAT, r.banDepth);
        if (!r.main && !r.bans) { console.log('[DW] Prompt empty - cleared'); return; }
        console.log('[DW] ✅ SUCCESS: rules at depth', r.depth, r.main ? '' : '(none this turn)', '| limits at depth', r.banDepth, r.bans ? '' : '(none)', '| strength', r.strength);
    } catch (e) {
        console.error("[DW] sendPromptToCore Error:", e);
    }
}

// ─── Preview: what is sent to the chat ────────────────────────────────────────

function isPreviewOpen() {
    return $('#dreamweaver-modal').hasClass('dw-preview-open');
}

function plural(n, one, few, many) {
    const m10 = n % 10, m100 = n % 100;
    return n + ' ' + (m10 === 1 && m100 !== 11 ? one : (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many));
}

function refreshPreview() {
    if (!isPreviewOpen()) return;
    const body = $('#dw-preview-body').empty();
    let r;
    try { r = computeInjection(getContext()); } catch (e) { r = { state: 'nocontext' }; console.error('[DW] preview:', e); }

    const note = (cls, text) => body.append($('<div class="dw-pv-note"></div>').addClass(cls).text(text));
    const strengthName = STRENGTH_LEVELS[getStrength()].name;
    if (r.state === 'nocontext' || r.state === 'nochat') { note('', 'Откройте чат: промпты вставляются в конкретный чат.'); return; }
    if (r.state === 'off') { note('dw-pv-off', 'Расширение выключено (кнопка питания вверху). Ничего не отправляется.'); return; }
    if (r.state === 'empty') { note('', 'Теги не выбраны, в чат ничего не уходит.'); return; }

    const who = r.speaker ? `персонаж ${r.speaker}` : 'без выбранного персонажа';
    $('#dw-preview-sub').text(`Сила «${strengthName}», ${who}. Это ровно то, что будет вставлено перед следующим ответом.`);

    // One entry per block, ordered like SillyTavern inserts them: the bigger the depth, the earlier in the chat.
    const entries = [
        { kind: 'rules', title: 'Правила', depth: r.depth, text: r.main },
        { kind: 'bans', title: 'Запреты', depth: r.banDepth, text: r.bans },
    ];
    entries.sort((a, b) => b.depth - a.depth); // stable: rules stay before bans on the same depth

    const gap = (text) => body.append($('<div class="dw-pv-gap"></div>').text(text));
    gap('начало чата и все более ранние сообщения');
    let prevDepth = null;
    entries.forEach(e => {
        if (prevDepth !== null) {
            const between = prevDepth - e.depth;
            gap(between > 0 ? `дальше ${plural(between, 'сообщение', 'сообщения', 'сообщений')} чата` : 'та же глубина: блоки идут подряд');
        }
        prevDepth = e.depth;

        const card = $('<div class="dw-pv-card"></div>').addClass('dw-pv-' + e.kind);
        const head = $('<div class="dw-pv-head"></div>');
        head.append($('<span class="dw-pv-title"></span>').html(e.kind === 'bans' ? '<i class="fa-solid fa-ban"></i> ' : '<i class="fa-solid fa-feather"></i> ').append(document.createTextNode(e.title)));
        head.append($('<span class="dw-pv-depth"></span>').text('глубина ' + e.depth));
        card.append(head);
        if (e.text) {
            head.append($('<span class="dw-pv-size"></span>').text(e.text.length + ' зн.'));
            head.append($('<button type="button" class="dw-pv-copy" title="Скопировать"><i class="fa-solid fa-copy"></i></button>').attr('data-kind', e.kind));
            card.append($('<pre class="dw-pv-text"></pre>').text(e.text));
            if (e.text.includes('{{')) card.append($('<div class="dw-pv-hint"></div>').text('Макросы {{char}} и {{user}} SillyTavern подставит сам при отправке.'));
            if (e.kind === 'bans' && isSmartBansOn()) {
                // word prohibitions that are not in the block right now because their words were not seen
                const recent = getRecentReplies(getContext());
                const waiting = r.activeTags.filter(t => t === BANNED_WORDS_TAG
                    ? !bannedWordsFound(recent).length
                    : !customPromptsData[t] && DETECTORS[t] && getTagType(findTagEl(t)) === 'sum-negative' && !detectViolations(t, recent).length);
                if (waiting.length) card.append($('<div class="dw-pv-hint"></div>').text('Ждут, слов не нашлось в последних ответах: ' + waiting.join(', ') + '.'));
            }
        } else {
            card.addClass('dw-pv-empty');
            let why;
            if (e.kind === 'rules') {
                why = r.activeTags.every(t => (customPromptsData[t] ? customNegative.has(t) : getTagType(findTagEl(t)) === 'sum-negative'))
                    ? 'Правил нет: выбраны только запреты.'
                    : (!r.includePositive
                        ? `В этом ответе правила не отправляются: на силе «${strengthName}» они уходят раз в ${r.every} ответа. Следующий раз через ${plural(r.nextRulesIn, 'ответ', 'ответа', 'ответов')}.`
                        : 'Правил нет.');
            } else {
                why = r.hasBanTags
                    ? `Запреты ждут: включено «Запреты по факту», а запрещённых слов в последних ${SMART_WINDOW} ответах не нашлось.`
                    : 'Запретов нет.';
            }
            card.append($('<div class="dw-pv-why"></div>').text(why));
        }
        body.append(card);
    });
    gap(prevDepth > 0 ? `дальше ${plural(prevDepth, 'сообщение', 'сообщения', 'сообщений')} чата, потом ответ` : 'сразу после последнего сообщения пишется ответ');
}

// The settings (strength, depths, smart bans) sit in a folded section of the footer: swipe up or tap the handle.
function setFooterOpen(open) {
    $('#dreamweaver-modal').toggleClass('dw-footer-open', !!open);
    $('#dw-footer-grab').attr('aria-expanded', open ? 'true' : 'false');
}

function setPreviewOpen(open) {
    $('#dreamweaver-modal').toggleClass('dw-preview-open', !!open);
    if (open) refreshPreview();
}

// ─── Save / Load ──────────────────────────────────────────────────────────────

function saveState() {
    try {
        const chatId = getChatId();
        if (!chatId) return;
        const activeTags = [];
        $('.dw-tag.active').each(function () { activeTags.push(getTagName(this)); });
        const state = { enabled: $('#dw-power-toggle').hasClass('active'), tags: activeTags };
        const chatData = getChatData(chatId);
        chatData.lastTarget = currentTargetChar;
        if (currentTargetChar === 'all') chatData.all = state;
        else {
            if (!chatData.chars) chatData.chars = {};
            chatData.chars[currentTargetChar] = state;
        }
        storeGlobalsFromUI();
        setChatData(chatData);
        updateSummaryUI();
    } catch (e) { console.error("[DW] saveState:", e); }
}

// Copy the global part of the UI state into settings (saved only if it changed).
function storeGlobalsFromUI() {
    const s = getSettings();
    s.custom = customPromptsData;
    s.customNeg = [...customNegative].filter(n => n in customPromptsData);
    s.favorites = favoriteTags.slice();
    s.depth = document.getElementById('dw-depth-input')?.value || '0';
    s.banDepth = document.getElementById('dw-ban-depth-input')?.value || '0';
    s.strength = getStrength();
    s.smartBans = isSmartBansOn();
    saveSettings();
}

function loadState() {
    try {
        const chatId = getChatId();
        const settings = getSettings();
        customPromptsData = settings.custom;
        customNegative = new Set(settings.customNeg);
        // Custom tags embedded in an imported chat: add the ones this device doesn't have yet.
        const meta = getContext()?.chatMetadata?.[META_KEY];
        const embedded = meta?.custom;
        if (embedded) {
            const embeddedNeg = new Set(meta.customNeg || []);
            let added = false;
            for (const [name, prompt] of Object.entries(embedded)) {
                if (!(name in customPromptsData)) {
                    customPromptsData[name] = prompt;
                    if (embeddedNeg.has(name)) customNegative.add(name);
                    added = true;
                }
            }
            if (added) { settings.customNeg = [...customNegative]; saveSettings(); }
        }
        const depthInput = document.getElementById('dw-depth-input');
        if (depthInput && settings.depth != null) depthInput.value = settings.depth;
        const banDepthInput = document.getElementById('dw-ban-depth-input');
        if (banDepthInput && settings.banDepth != null) banDepthInput.value = settings.banDepth;
        // Existing users have no saved strength: keep the old wording (level 3) and don't touch their depth.
        $('#dw-strength-input').val(STRENGTH_LEVELS[settings.strength] ? settings.strength : DEFAULT_STRENGTH);
        updateStrengthLabel();
        $('#dw-smart-bans').prop('checked', !!settings.smartBans);
        favoriteTags = Array.isArray(settings.favorites) ? settings.favorites.filter(n => typeof n === 'string') : [];
        if (chatId) migrateLegacyChatData(chatId);
        renderCustomTags();
        renderBannedWords();
        if (!chatId) {
            // No chat open: don't keep showing the previous chat's selection.
            $('.dw-tag').removeClass('active');
            updateSummaryUI();
            return;
        }
        const chatData = getChatData(chatId);
        currentTargetChar = chatData.lastTarget || 'all';
        applyTargetState(chatData);
    } catch (e) { console.error("[DW] loadState:", e); }
}

// Re-apply tag selection for currentTargetChar without re-reading lastTarget.
function loadStateForTarget() {
    try {
        const chatId = getChatId();
        if (!chatId) return;
        applyTargetState(getChatData(chatId));
    } catch (e) { console.error("[DW] loadStateForTarget:", e); }
}

function applyTargetState(chatData) {
    const state = (currentTargetChar === 'all') ? (chatData.all || { enabled: true, tags: [] }) : (chatData.chars?.[currentTargetChar] || { enabled: true, tags: [] });
    $('.dw-tag').removeClass('active');
    (state.tags || []).forEach(t => { findTagEl(t).addClass('active'); });
    $('#dw-power-toggle').toggleClass('active', state.enabled !== false);
    updateSummaryUI();
}

// ─── UI ───────────────────────────────────────────────────────────────────────

function renderCustomTags() {
    const container = $('#dw-custom-tags-container');
    container.empty();
    Object.keys(customPromptsData).forEach(name => { container.append(buildCustomTagEl(name)); });
    const chatId = getChatId();
    if (chatId) {
        const chatData = getChatData(chatId);
        {
            const state = (currentTargetChar === 'all') ? chatData.all : (chatData.chars?.[currentTargetChar]);
            if (state && state.tags) {
                state.tags.forEach(t => {
                    container.find('.dw-custom-tag').filter(function () { return getTagName(this) === t; }).addClass('active');
                });
            }
        }
    }
}

function buildCustomTagEl(name) {
    const neg = customNegative.has(name);
    return $(`<div class="dw-tag dw-custom-tag dw-custom-item${neg ? ' dw-negative-tag' : ''}"${neg ? ' title="Запрет"' : ''}>${neg ? '<i class="fa-solid fa-ban dw-custom-kind-icon"></i>' : ''}<span class="dw-custom-tag-name">${escapeHtml(name)}</span><span class="dw-custom-actions"><i class="fa-solid fa-star dw-fav-toggle" title="В избранное"></i><i class="fa-solid fa-pen dw-custom-edit"></i><i class="fa-solid fa-trash dw-custom-delete"></i></span></div>`);
}

// Kind switch in the custom tag form: 'rule' (regular instruction) or 'negative' (prohibition).
function getCustomKind() {
    return $('.dw-kind-btn.active').attr('data-kind') === 'negative' ? 'negative' : 'rule';
}

function setCustomKind(kind) {
    const k = kind === 'negative' ? 'negative' : 'rule';
    $('.dw-kind-btn').each(function () { $(this).toggleClass('active', $(this).attr('data-kind') === k); });
    $('#dw-custom-prompt').attr('placeholder', k === 'negative'
        ? 'Что ИИ нельзя делать или писать (например: Never mention the weather)...'
        : 'Текст промпта (правило для ИИ)...');
}

function updateSummaryUI() {
    // Rebuilding the footer must not move anything: remember both scroll positions and put them back.
    const contentEl = document.querySelector('#dreamweaver-modal .dw-content');
    const stripEl = document.getElementById('dw-selected-tags');
    const keepTop = contentEl ? contentEl.scrollTop : 0;
    const keepLeft = stripEl ? stripEl.scrollLeft : 0;
    const selectedUI = [];
    const processedTags = new Set();
    
    $('.dw-tag.active').each(function () {
        const txt = getTagName(this);
        if (!txt) return;
        processedTags.add(txt);
        selectedUI.push({ text: txt, type: getTagType(this) });
    });

    if (currentTargetChar !== 'all') {
        const chatId = getChatId();
        const chatData = getChatData(chatId);

        if (chatData.all?.enabled && chatData.all?.tags) {
            chatData.all.tags.forEach(t => {
                if (!processedTags.has(t)) {
                    const cls = getTagType(findTagEl(t));
                    selectedUI.push({ text: t + ' (Global)', tag: t, type: cls + ' sum-inherited', inherited: true });
                    processedTags.add(t);
                }
            });
        }
    }

    // The list below scrolls when long, so the total goes into the title.
    $('.dw-footer-title').text(selectedUI.length ? `Выбрано: ${selectedUI.length}` : 'Выбрано:');
    const summaryContainer = $('#dw-selected-tags');
    let recentTexts = null;
    if (isSmartBansOn()) {
        try { recentTexts = getRecentReplies(getContext()); } catch { recentTexts = null; }
    }
    if (selectedUI.length > 0) {
        summaryContainer.empty();
        selectedUI.forEach(tag => {
            const el = $(`<span class="dw-summary-tag ${tag.type}"></span>`).text(tag.text).attr('data-tag', tag.tag ?? tag.text);
            if (tag.inherited) el.attr('title', 'Глобальный тег — снимается в режиме «Глобально»');
            // Smart bans: show whether a detectable prohibition is currently sent or waiting.
            const name = tag.tag ?? tag.text;
            if (name === BANNED_WORDS_TAG) {
                const all = getBannedWords();
                const found = recentTexts ? bannedWordsFound(recentTexts) : all;
                if (!all.length) el.addClass('sum-sleeping').attr('title', 'Список слов пуст: откройте его карандашом на теге Banned Words.');
                else if (found.length) el.attr('title', recentTexts ? `Замечено в последних ответах: ${found.join(', ')}. Запрет отправляется.` : `Слов в списке: ${all.length}. Запрет отправляется.`);
                else el.addClass('sum-sleeping').attr('title', `Ждёт: в последних ${SMART_WINDOW} ответах слов из списка не встречалось, поэтому не отправляется.`);
            } else if (recentTexts && DETECTORS[name] && el.hasClass('sum-negative') && !customPromptsData[name]) {
                const words = detectViolations(name, recentTexts);
                if (words.length) el.attr('title', `Замечено в последних ответах: ${words.join(', ')}. Запрет отправляется.`);
                else el.addClass('sum-sleeping').attr('title', `Ждёт: в последних ${SMART_WINDOW} ответах не встречалось, поэтому не отправляется.`);
            }
            summaryContainer.append(el);
        });
    } else { summaryContainer.text('Ничего не выбрано'); }
    renderFavorites();
    renderPresets();
    if (stripEl) stripEl.scrollLeft = keepLeft;
    if (contentEl) contentEl.scrollTop = keepTop;
    updateSelectedStrip();
    refreshPreview();
}

// The selected tags are one scrolling row; the fade on the right edge shows there is more.
function updateSelectedStrip() {
    const el = document.getElementById('dw-selected-tags');
    if (!el) return;
    const more = el.scrollWidth - el.clientWidth - el.scrollLeft > 2;
    $(el).toggleClass('dw-more', more);
}


// ─── Presets (saved tag sets) ────────────────────────────────────────────────
// A preset is the selected tags plus strength and both depths. Applying one replaces the current
// selection; tags that no longer exist (a deleted custom tag) are skipped.

function currentTagNames() {
    const names = [];
    $('.dw-tag.active').each(function () { const n = getTagName(this); if (n) names.push(n); });
    return names;
}

function getPresets() {
    const s = getSettings();
    if (!Array.isArray(s.presets)) s.presets = [];
    return s.presets;
}

function renderPresets() {
    const list = $('#dw-preset-list');
    if (!list.length) return;
    list.empty();
    const presets = getPresets();
    const cur = new Set(currentTagNames());
    if (!presets.length) list.append('<span class="dw-preset-empty">Выберите теги и сохраните их набором, чтобы вернуться к ним одним нажатием.</span>');
    presets.forEach((p, i) => {
        const same = presetIsOn(p, cur);
        const lvl = STRENGTH_LEVELS[p.strength]?.name;
        const el = $('<span class="dw-preset"></span>').attr('data-i', i).toggleClass('active', same)
            .attr('title', `${p.tags.join(', ')}${lvl ? `\nСила: ${lvl}` : ''}
Нажмите, чтобы включить или выключить набор`);
        el.append($('<span class="dw-preset-name"></span>').text(p.name));
        el.append($('<span class="dw-preset-count"></span>').text(p.tags.length));
        el.append('<i class="fa-solid fa-xmark dw-preset-del" title="Удалить набор"></i>');
        list.append(el);
    });
}

function openPresetForm(open) {
    $('#dw-preset-form').prop('hidden', !open);
    $('#dw-preset-save').toggleClass('on', open);
    if (open) {
        const input = document.getElementById('dw-preset-name');
        input.value = ''; // the same name as an existing set updates it
        input.focus({ preventScroll: true });
        input.select();
    }
}

function savePreset() {
    const name = String($('#dw-preset-name').val() || '').trim().slice(0, 40);
    if (!name) { notify('warning', 'Введите название набора'); return; }
    const tags = currentTagNames();
    if (!tags.length) { notify('warning', 'Сначала выберите теги'); return; }
    const preset = {
        name, tags,
        strength: getStrength(),
        depth: document.getElementById('dw-depth-input')?.value || '0',
        banDepth: document.getElementById('dw-ban-depth-input')?.value || '0',
    };
    const presets = getPresets();
    const at = presets.findIndex(p => p.name.toLowerCase() === name.toLowerCase());
    if (at >= 0) presets[at] = preset; else presets.push(preset);
    saveSettings();
    openPresetForm(false);
    renderPresets();
    notify('success', at >= 0 ? `Набор «${name}» обновлён` : `Набор «${name}» сохранён`);
}

// A preset is "on" when every tag of it that still exists is selected. Several presets can be on at once.
function presetIsOn(p, cur = new Set(currentTagNames())) {
    const existing = p.tags.filter(t => findTagEl(t).length);
    return existing.length > 0 && existing.every(t => cur.has(t));
}

// Click toggles the set: off -> its tags are added (and its strength and depths are applied),
// on -> only its tags are removed, the rest of the selection stays.
function applyPreset(i) {
    const p = getPresets()[i];
    if (!p) return;
    if (presetIsOn(p)) {
        p.tags.forEach(t => findTagEl(t).removeClass('active'));
        saveState();
        return;
    }
    let missing = 0;
    p.tags.forEach(t => { const el = findTagEl(t); if (el.length) el.addClass('active'); else missing++; });
    if (STRENGTH_LEVELS[p.strength]) $('#dw-strength-input').val(p.strength);
    updateStrengthLabel();
    if (p.depth != null) $('#dw-depth-input').val(p.depth);
    if (p.banDepth != null) $('#dw-ban-depth-input').val(p.banDepth);
    saveState();
    if (missing) notify('warning', `Не нашлось тегов: ${missing}`);
}

function deletePreset(i) {
    const presets = getPresets();
    if (!presets[i]) return;
    presets.splice(i, 1);
    saveSettings();
    renderPresets();
}

// ─── Favorites ───────────────────────────────────────────────────────────────
// Favorites are shortcuts, not copies: they have no .dw-tag class (so they never count as selected
// tags themselves) and clicking one toggles the original tag in its category.

// Put a star on every preset tag (custom tags get theirs in buildCustomTagEl).
function addFavoriteStars() {
    $('.dw-tag:not(.dw-custom-item)').each(function () {
        if (!$(this).children('.dw-fav-toggle').length) {
            $(this).append('<i class="fa-solid fa-star dw-fav-toggle" title="В избранное"></i>');
        }
    });
}

function renderFavorites() {
    const container = $('#dw-fav-container');
    if (!container.length) return;
    container.empty();
    const existing = favoriteTags.filter(n => findTagEl(n).length);
    existing.forEach(name => {
        const orig = findTagEl(name);
        const active = orig.hasClass('active');
        const el = $('<span class="dw-fav-item"></span>')
            .attr('data-tag', name)
            .attr('title', orig.attr('data-desc') || customPromptsData[name] || '')
            .text(name)
            .toggleClass('active', active);
        if (active) el.addClass(getTagType(orig));
        el.append('<i class="fa-solid fa-xmark dw-fav-remove" title="Убрать из избранного"></i>');
        container.append(el);
    });
    $('#dw-fav-empty').toggle(existing.length === 0);
    $('.dw-fav-toggle').each(function () {
        $(this).toggleClass('on', favoriteTags.includes(getTagName($(this).closest('.dw-tag'))))
            .attr('title', $(this).hasClass('on') ? 'Убрать из избранного' : 'В избранное');
    });
}

function toggleFavorite(name, on) {
    if (!name) return;
    const has = favoriteTags.includes(name);
    if (on === undefined) on = !has;
    if (on && !has) favoriteTags.push(name);
    if (!on && has) favoriteTags = favoriteTags.filter(n => n !== name);
    getSettings().favorites = favoriteTags.slice();
    saveSettings();
    renderFavorites();
}

function populateCharacterDropdown() {
    const list = $('#dw-char-list');
    list.empty();
    try {
        const ctx = getContext();
        if (!ctx) return;
        const chatCharsMap = new Map();
        const chatId = getChatId();
        if (ctx.groupId) {
            const group = ctx.groups.find(x => String(x.id) === String(ctx.groupId));
            if (group) group.members.forEach(m => {
                const char = ctx.characters.find(c => c && c.avatar === m);
                if (char) chatCharsMap.set(char.name, `/characters/${char.avatar}`);
            });
        } else if (ctx.characterId !== undefined) {
            const char = ctx.characters[ctx.characterId];
            if (char) chatCharsMap.set(char.name, `/characters/${char.avatar}`);
        }
        if (chatCharsMap.size === 0) { $('#dw-char-btn').hide(); return; }
        if (!isGroupChat()) {
            const [name, url] = [...chatCharsMap.entries()][0];
            if (currentTargetChar !== 'all') { currentTargetChar = 'all'; loadStateForTarget(); }
            updateCharBtn(name, url);
            $('#dw-char-btn').show().css('cursor', 'default');
            return;
        }
        $('#dw-char-btn').show().css('cursor', 'pointer');
        list.append(`<div class="dw-char-option" data-name="all" data-avatar=""><i class="fa-solid fa-globe"></i><span>Глобально</span></div>`);
        chatCharsMap.forEach((url, name) => {
            const img = (url && url !== 'undefined') ? `<img src="${escapeHtml(url)}" alt="">` : `<i class="fa-solid fa-user"></i>`;
            list.append(`<div class="dw-char-option" data-name="${escapeHtml(name)}" data-avatar="${escapeHtml(url)}">${img}<span>${escapeHtml(name)}</span></div>`);
        });
        // Match by attribute value, not a CSS selector: names with quotes would break the selector.
        let opt = list.find('.dw-char-option').filter(function () { return $(this).attr('data-name') === currentTargetChar; });
        if (opt.length === 0) {
            // Saved target is no longer in this group: fall back to global and show its state.
            opt = list.find('.dw-char-option[data-name="all"]');
            if (currentTargetChar !== 'all') { currentTargetChar = 'all'; loadStateForTarget(); }
        }
        updateCharBtn(currentTargetChar, opt.attr('data-avatar'));
    } catch (e) { console.error("[DW] Dropdown Error:", e); }
}

function updateCharBtn(name, url) {
    if (name === 'all') $('#dw-char-btn').html('<i class="fa-solid fa-globe"></i>');
    else if (url) $('#dw-char-btn').html(`<img src="${escapeHtml(url)}" alt="" style="width:100%;height:100%;object-fit:cover;">`);
    else $('#dw-char-btn').html('<i class="fa-solid fa-user"></i>');
}

// Accepts our export format ({ type: 'dreamweaver-tags', tags: [...] }) and a plain { name: prompt } map.
function parseImportedTags(data) {
    const list = Array.isArray(data?.tags) ? data.tags
        : (data && typeof data === 'object' && !Array.isArray(data))
            ? Object.entries(data).filter(([, v]) => typeof v === 'string').map(([name, prompt]) => ({ name, prompt }))
            : null;
    if (!list) throw new Error('unsupported format');
    return list
        .filter(t => t && typeof t.name === 'string' && typeof t.prompt === 'string' && t.name.trim() && t.prompt.trim())
        .map(t => ({ name: t.name.trim(), prompt: t.prompt.trim(), negative: !!t.negative }));
}

// SillyTavern's toastr if present, otherwise the console.
function notify(type, message) {
    try {
        if (window.toastr && typeof window.toastr[type] === 'function') { window.toastr[type](message, 'Dreamweaver'); return; }
    } catch { /* ignore */ }
    console.log(`[DW] ${message}`);
}

// ─── Full-screen mode ────────────────────────────────────────────────────────
// Phones (narrow screens) always get the full-screen layout; elsewhere it is a header toggle,
// on by default and remembered in localStorage. No Fullscreen API: that hides the system bars and
// in TauriTavern is a separate presentation state; a fixed panel over the content viewport is
// what the host expects from extensions.
const PHONE_QUERY = window.matchMedia('(max-width: 600px)');

function isFullscreenPreferred() {
    return getSettings().fullscreen !== false;
}

function applyFullscreen() {
    const forced = PHONE_QUERY.matches;
    const on = forced || isFullscreenPreferred();
    $('#dreamweaver-modal').toggleClass('dw-fullscreen', on);
    $('#dw-fullscreen-toggle').toggle(!forced)
        .attr('title', on ? 'Окном' : 'На весь экран')
        .find('i').toggleClass('fa-compress', on).toggleClass('fa-expand', !on);
}

// ─── Which sections are open ─────────────────────────────────────────────────
// Remembered on this device (UI state, not worth a settings.json write) so the window opens the
// way it was left. With nothing remembered yet, only "Избранное" is open, and only if it has tags.
const OPEN_KEY = 'dw_ui_open';

function sectionKey(el) {
    const $el = $(el);
    if ($el.hasClass('dw-category')) return ($el.attr('class').match(/cat-[a-z]+/) || [''])[0];
    return 'sub:' + $el.children('.dw-sub-title').find('h5').text().trim();
}

function saveOpenState() {
    try {
        const open = $('#dreamweaver-modal .dw-category.dw-open, #dreamweaver-modal .dw-sub-category.dw-open').map(function () { return sectionKey(this); }).get();
        localStorage.setItem(OPEN_KEY, JSON.stringify(open));
    } catch { /* storage unavailable: the state just isn't remembered */ }
}

function restoreOpenState() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(OPEN_KEY)); } catch { saved = null; }
    const all = $('#dreamweaver-modal .dw-category, #dreamweaver-modal .dw-sub-category');
    if (!Array.isArray(saved)) {
        all.removeClass('dw-open');
        $('.cat-favorites').toggleClass('dw-open', favoriteTags.length > 0);
        return;
    }
    const open = new Set(saved);
    all.each(function () { $(this).toggleClass('dw-open', open.has(sectionKey(this))); });
}

// The extension name is shown whenever it fits next to the buttons, and hidden only when it doesn't.
function fitHeaderTitle() {
    const header = document.querySelector('#dreamweaver-modal .dw-header');
    const title = header?.querySelector('h3');
    const controls = header?.querySelector('.dw-header-controls');
    if (!title || !controls || !header.clientWidth) return;
    header.classList.remove('dw-no-title');
    const cs = getComputedStyle(header);
    const room = header.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const need = title.scrollWidth + parseFloat(getComputedStyle(title).marginRight) + controls.offsetWidth;
    header.classList.toggle('dw-no-title', need > room);
}

function watchHeaderTitle() {
    const header = document.querySelector('#dreamweaver-modal .dw-header');
    if (!header || typeof ResizeObserver === 'undefined') return;
    let queued = false;
    const ro = new ResizeObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; fitHeaderTitle(); });
    });
    ro.observe(header);
    const controls = header.querySelector('.dw-header-controls');
    if (controls) ro.observe(controls); // the avatar button appears in group chats
}

function createUI() {
    if ($("#extensionsMenu").length > 0 && $("#dw-menu-item-container").length === 0) {
        $("#extensionsMenu").append(`<div id="dw-menu-item-container" class="extension_container interactable" tabindex="0"><div id="dw-menu-item" class="list-group-item flex-container flexGap5 interactable" tabindex="0"><div class="dw-icon-wrapper"><img src="${extensionFolderPath}img/icon.png" class="dw-menu-icon"></div><span>Dreamweaver</span></div></div>`);
    }
}

async function init() {
    console.log('[DW] init() START');
    await loadPrompts();
    await loadHTML();
    addFavoriteStars();
    watchHeaderTitle();
    setInterval(createUI, 1000);
    loadState();
    restoreOpenState();
    populateCharacterDropdown();

    const collapseExpanded = () => {
        const expanded = $('.dw-textarea-wrapper.expanded');
        if (expanded.length === 0) return false;
        expanded.removeClass('expanded');
        $('#dreamweaver-modal').removeClass('dw-has-expanded');
        $('#dw-custom-prompt-expand i').removeClass('fa-compress').addClass('fa-expand');
        return true;
    };
    const closeCharList = () => { const l = $('#dw-char-list'); if (l.is(':visible')) l.stop(true, true).fadeOut(100); };
    const openModal = () => {
        loadState();
        populateCharacterDropdown();
        $('#dw-char-list').stop(true, true).hide();
        setPreviewOpen(false);
        setFooterOpen(false);
        setWordsWindowOpen(false);
        applyFullscreen();
        $('#dreamweaver-modal').stop(true, true).fadeIn(200);
    };
    applyFullscreen();
    // rotating a tablet / resizing a window across the phone breakpoint
    if (PHONE_QUERY.addEventListener) PHONE_QUERY.addEventListener('change', applyFullscreen);
    else if (PHONE_QUERY.addListener) PHONE_QUERY.addListener(applyFullscreen);
    $(document).on('click', '#dw-fullscreen-toggle', () => {
        getSettings().fullscreen = !isFullscreenPreferred();
        saveSettings();
        applyFullscreen();
    });
    const closeModal = () => {
        if (collapseExpanded()) return;
        closeCharList();
        $('#dreamweaver-modal').stop(true, true).fadeOut(200);
    };

    $(document).on('click', '#dw-menu-item', openModal);
    $(document).on('keydown', '#dw-menu-item-container, #dw-menu-item', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); openModal(); }
    });

    // Close on backdrop only when the press also started on the backdrop; otherwise selecting
    // text in an input and releasing outside the window would close the modal.
    let backdropPress = false;
    const isBackdrop = (el) => el.id === 'dreamweaver-modal' || $(el).hasClass('dw-flex-center');
    $(document).on('mousedown touchstart', '#dreamweaver-modal', (e) => { backdropPress = isBackdrop(e.target); });
    $(document).on('click', '#dw-close', (e) => { e.stopPropagation(); closeModal(); });
    $(document).on('click', '#dreamweaver-modal', (e) => {
        if (isBackdrop(e.target) && backdropPress) closeModal();
        backdropPress = false;
    });
    $(document).on('keydown', (e) => {
        if (e.key !== 'Escape' || !$('#dreamweaver-modal').is(':visible')) return;
        e.preventDefault();
        e.stopPropagation();
        if (isWordsWindowOpen()) setWordsWindowOpen(false);
        else if (!$('#dw-preset-form').prop('hidden')) openPresetForm(false);
        else if ($('#dw-char-list').is(':visible')) closeCharList();
        else if ($('#dreamweaver-modal').hasClass('dw-footer-open')) setFooterOpen(false);
        else if (isPreviewOpen() && !$('.dw-textarea-wrapper.expanded').length) setPreviewOpen(false);
        else closeModal();
    });

    $(document).on('click', '#dw-char-btn', (e) => { if (isGroupChat()) { e.stopPropagation(); $('#dw-char-list').stop(true, true).fadeToggle(100); } });
    $(document).on('click', '.dw-char-option', function(e) {
        e.stopPropagation();
        // attr() instead of data(): data() turns names like "123" into numbers.
        const newName = $(this).attr('data-name');
        const avatarUrl = $(this).attr('data-avatar');
        if (newName === currentTargetChar) { $('#dw-char-list').fadeOut(100); return; }

        // Update metadata in storage before loading the new state
        const chatId = getChatId();
        if (chatId) {
            const chatData = getChatData(chatId);
            chatData.lastTarget = newName;
            setChatData(chatData);
        }

        currentTargetChar = newName;
        updateCharBtn(currentTargetChar, avatarUrl);
        $('#dw-char-list').fadeOut(100);
        loadState();
    });
    $(document).on('click', (e) => { if (!$(e.target).closest('#dw-char-selector').length) closeCharList(); });
    $(document).on('click', '#dw-power-toggle', function() { $(this).toggleClass('active'); saveState(); });
    // Favorites: the star must not also toggle the tag it sits on.
    $(document).on('click', '.dw-fav-toggle', function(e) {
        e.stopPropagation();
        toggleFavorite(getTagName($(this).closest('.dw-tag')));
    });
    $(document).on('click', '.dw-fav-remove', function(e) {
        e.stopPropagation();
        toggleFavorite($(this).closest('.dw-fav-item').attr('data-tag'), false);
    });
    $(document).on('click', '.dw-fav-item', function() {
        const orig = findTagEl($(this).attr('data-tag'));
        if (!orig.length) return;
        if (orig.hasClass('dw-custom-item')) orig.find('.dw-custom-tag-name').trigger('click');
        else orig.trigger('click');
    });
    $(document).on('click', '.dw-tag:not(.dw-custom-item)', function() { $(this).toggleClass('active'); saveState(); });
    $(document).on('click', '.dw-custom-tag-name', function(e) { e.stopPropagation(); $(this).closest('.dw-tag').toggleClass('active'); saveState(); });
    $(document).on('click', '.dw-custom-delete', function(e) { 
        e.stopPropagation(); 
        const n = $(this).closest('.dw-tag').find('.dw-custom-tag-name').text().trim(); 
        if (confirm(`Вы уверены, что хотите удалить тег "${n}"?`)) {
            delete customPromptsData[n];
            customNegative.delete(n);
            favoriteTags = favoriteTags.filter(f => f !== n);
            $(this).closest('.dw-tag').remove();
            saveState(); 
        }
    });
    $(document).on('click', '.dw-custom-edit', function(e) { e.stopPropagation(); const tagEl = $(this).closest('.dw-tag'); const n = tagEl.find('.dw-custom-tag-name').text().trim(); const isActive = tagEl.hasClass('active'); $('#dw-custom-name').val(n).data('editing', n).data('was-active', isActive); $('#dw-custom-prompt').val(customPromptsData[n]); setCustomKind(customNegative.has(n) ? 'negative' : 'rule'); $('#dw-custom-add').text('Сохранить'); });
    $(document).on('click', '.dw-kind-btn', function() { setCustomKind($(this).attr('data-kind')); });
    $(document).on('input', '#dw-depth-input, #dw-ban-depth-input', saveState);
    // Moving the slider also sets the level's depth; the depth field can still be adjusted afterwards.
    $(document).on('change', '#dw-smart-bans', saveState);
    $(document).on('input', '#dw-strength-input', () => {
        $('#dw-depth-input').val(STRENGTH_LEVELS[getStrength()].depth);
        updateStrengthLabel();
        saveState();
    });
    $(document).on('click', '#dw-preset-save', () => openPresetForm($('#dw-preset-form').prop('hidden')));
    $(document).on('click', '#dw-preset-ok', savePreset);
    $(document).on('click', '#dw-preset-cancel', () => openPresetForm(false));
    // Phone keyboards: Enter / "Done" is caught as a form submit (Android keyboards often send no usable
    // keydown), a typed comma is caught on input, and the buttons keep the focus so the keyboard does
    // not close and shift the layout between the tap and the click.
    $(document).on('submit', '#dw-word-form', function (e) {
        e.preventDefault();
        const input = document.getElementById('dw-word-input');
        addBannedWords(input.value);
        input.value = '';
    });
    $(document).on('input', '#dw-word-input', function () {
        if (!/[,;]/.test(this.value)) return;
        const parts = this.value.split(/[,;]/);
        const rest = parts.pop();
        addBannedWords(parts.join(','));
        this.value = rest.trimStart();
    });
    $(document).on('keydown', '#dw-word-input', function (e) {
        if (e.key === 'Escape' && this.value) { e.preventDefault(); e.stopPropagation(); this.value = ''; }
    });
    $(document).on('paste', '#dw-word-input', function (e) {
        const text = (e.originalEvent || e).clipboardData?.getData('text') || '';
        if (!/[\n]/.test(text)) return; // commas are handled on input; a list in lines would lose its breaks
        e.preventDefault();
        addBannedWords(text);
    });
    $(document).on('mousedown', '#dw-word-add, .dw-word-del', function (e) { e.preventDefault(); });
    $(document).on('click', '.dw-words-edit', function (e) { e.stopPropagation(); setWordsWindowOpen(true); });
    $(document).on('click', '#dw-words-close', () => setWordsWindowOpen(false));
    $(document).on('click', '#dw-words-window', function (e) { if (e.target === this) setWordsWindowOpen(false); });
    $(document).on('click', '.dw-word-del', function (e) {
        e.stopPropagation();
        removeBannedWord(parseInt($(this).closest('.dw-word').attr('data-index'), 10));
    });

    $(document).on('keydown', '#dw-preset-name', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); savePreset(); }
    });
    $(document).on('click', '.dw-preset-del', function (e) { e.stopPropagation(); deletePreset(+$(this).closest('.dw-preset').attr('data-i')); });
    $(document).on('click', '.dw-preset', function () { applyPreset(+$(this).attr('data-i')); });
    $(document).on('click', '#dw-footer-grab', () => setFooterOpen(!$('#dreamweaver-modal').hasClass('dw-footer-open')));
    $(document).on('keydown', '#dw-footer-grab', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFooterOpen(!$('#dreamweaver-modal').hasClass('dw-footer-open')); }
    });
    // swipe up on the footer opens the settings, swipe down folds them (sliders and fields are left alone)
    (function () {
        let sx = 0, sy = 0, track = false;
        $(document).on('touchstart', '#dreamweaver-modal .dw-footer', function (e) {
            track = !$(e.target).closest('input, textarea, select, label').length;
            const t = e.originalEvent.touches[0];
            sx = t.clientX; sy = t.clientY;
        });
        $(document).on('touchend touchcancel', '#dreamweaver-modal .dw-footer', function (e) {
            if (!track) return;
            track = false;
            const t = e.originalEvent.changedTouches[0];
            const dx = t.clientX - sx, dy = t.clientY - sy;
            if (Math.abs(dy) < 28 || Math.abs(dy) < Math.abs(dx) * 1.4) return;
            setFooterOpen(dy < 0);
        });
    })();
    $(document).on('click', '.dw-pv-open', () => setPreviewOpen(!isPreviewOpen()));
    $(document).on('click', '#dw-preview-close', () => setPreviewOpen(false));
    $(document).on('click', '.dw-pv-copy', async function () {
        const text = $(this).closest('.dw-pv-card').find('.dw-pv-text').text();
        try { await navigator.clipboard.writeText(text); notify('success', 'Скопировано'); }
        catch {
            const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
            try { document.execCommand('copy'); notify('success', 'Скопировано'); } catch { notify('error', 'Не удалось скопировать'); }
            ta.remove();
        }
    });
    // mouse wheel scrolls the selected-tags row sideways; touch scrolls it natively
    $('#dw-selected-tags').on('wheel', function (e) {
        const ev = e.originalEvent;
        if (this.scrollWidth <= this.clientWidth) return;
        this.scrollLeft += Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
        e.preventDefault();
        updateSelectedStrip();
    }).on('scroll', updateSelectedStrip);
    $(window).on('resize', updateSelectedStrip);
    $(document).on('click', '#dw-info-toggle', function() { $('#dreamweaver-modal').toggleClass('show-descriptions'); $(this).toggleClass('active'); });
    $(document).on('click', '#dw-custom-prompt-expand', function() {
        const wrapper = $(this).closest('.dw-textarea-wrapper');
        const isExpanded = wrapper.toggleClass('expanded').hasClass('expanded');
        $('#dreamweaver-modal').toggleClass('dw-has-expanded', isExpanded);
        $(this).find('i').toggleClass('fa-expand fa-compress');
        if (isExpanded) {
            setTimeout(() => wrapper.find('textarea').focus(), 100);
        }
    });
    $(document).on('click', '.dw-summary-tag', function() {
        if ($(this).hasClass('sum-inherited')) return; // belongs to the global set, not this character
        const txt = $(this).attr('data-tag') ?? $(this).text();
        findTagEl(txt).removeClass('active');
        saveState();
    });
    // Accordions: just toggle a class. Showing/hiding and the reveal animation are pure CSS
    // (opacity + transform, see .dw-open in style.css). The old jQuery slideToggle animated the
    // height in JS, re-laying out and repainting the whole window (under the blur) on every frame,
    // which stuttered on phones.
    $(document).on('click', '.dw-cat-title, .dw-sub-title', function() {
        const section = $(this).parent().toggleClass('dw-open');
        if (section.hasClass('dw-open')) {
            section.addClass('dw-anim');
            setTimeout(() => section.removeClass('dw-anim'), 260);
        }
        saveOpenState();
    });
    // ─── Export / import of custom tags ───
    $(document).on('click', '#dw-custom-export', () => {
        const names = Object.keys(customPromptsData);
        if (!names.length) { notify('info', 'Нет кастомных тегов для экспорта'); return; }
        const payload = {
            type: 'dreamweaver-tags',
            version: 1,
            exported: new Date().toISOString(),
            tags: names.map(name => ({ name, prompt: customPromptsData[name], negative: customNegative.has(name) })),
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `dreamweaver-tags-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        // TauriTavern saves a[download] through its native bridge and reads the blob asynchronously,
        // so the URL must outlive the click.
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    });
    $(document).on('click', '#dw-custom-import', () => $('#dw-custom-import-file').val('').trigger('click'));
    $(document).on('change', '#dw-custom-import-file', async function () {
        const file = this.files?.[0];
        if (!file) return;
        let tags;
        try {
            tags = parseImportedTags(JSON.parse(await file.text()));
        } catch (e) {
            console.error('[DW] import:', e);
            notify('error', 'Не удалось прочитать файл: это не файл тегов Dreamweaver');
            return;
        }
        if (!tags.length) { notify('info', 'В файле нет тегов'); return; }
        const conflicts = tags.filter(t => t.name in customPromptsData && customPromptsData[t.name] !== t.prompt);
        const replace = conflicts.length > 0 &&
            confirm(`${conflicts.length} тег(ов) с такими же названиями уже есть, но с другим текстом. Заменить их версией из файла?\n\nОК — заменить, Отмена — оставить ваши.`);
        let added = 0, replaced = 0;
        for (const t of tags) {
            const exists = t.name in customPromptsData;
            if (exists && customPromptsData[t.name] !== t.prompt && !replace) continue;
            if (!exists) added++;
            else if (customPromptsData[t.name] !== t.prompt) replaced++;
            customPromptsData[t.name] = t.prompt;
            if (t.negative) customNegative.add(t.name); else customNegative.delete(t.name);
        }
        renderCustomTags();
        saveState();
        notify('success', `Импорт: добавлено ${added}, заменено ${replaced}`);
    });
    $(document).on('click', '#dw-custom-add', () => {
        const n = $('#dw-custom-name').val().trim(), p = $('#dw-custom-prompt').val().trim();
        const editing = $('#dw-custom-name').data('editing');
        let wasActive = $('#dw-custom-name').data('was-active');
        if (wasActive === undefined) wasActive = true;
        if (n && p) {
            if (editing && editing !== n && customPromptsData[editing]) {
                delete customPromptsData[editing];
                customNegative.delete(editing);
                // keep a renamed custom tag in favorites, in the same position
                favoriteTags = favoriteTags.map(f => (f === editing ? n : f)).filter((f, i, a) => a.indexOf(f) === i);
                $('.dw-custom-tag').filter(function() { return getTagName(this) === editing; }).remove();
            }
            if (customPromptsData[n]) {
                const existing = $('.dw-custom-tag').filter(function() { return getTagName(this) === n; });
                if (existing.hasClass('active')) wasActive = true;
                existing.remove();
            }
            customPromptsData[n] = p;
            if (getCustomKind() === 'negative') customNegative.add(n);
            else customNegative.delete(n);
            const el = buildCustomTagEl(n);
            if (wasActive) el.addClass('active');
            $('#dw-custom-tags-container').append(el);
            $('#dw-custom-name').val('').removeData('editing').removeData('was-active');
            $('#dw-custom-prompt').val('');
            setCustomKind('rule');
            $('#dw-custom-add').text('Создать тег');
            saveState(); 
        }
    });
    console.log('[DW] init() DONE');
}

// ─── Events ───────────────────────────────────────────────────────────────────

console.log('[DW] Registering listeners...');

// Primary Event
eventSource.on(event_types.GENERATION_AFTER_COMMANDS, () => {
    console.log('[DW] EVENT: GENERATION_AFTER_COMMANDS');
    sendPromptToCore();
});

// Fail-safe 1: Right before combine (Standard for newer ST)
eventSource.on(event_types.GENERATE_BEFORE_COMBINE_PROMPTS, () => {
    console.log('[DW] EVENT FAILSAFE: GENERATE_BEFORE_COMBINE_PROMPTS');
    sendPromptToCore();
});

// Fail-safe 2: Generation started
eventSource.on(event_types.GENERATION_STARTED, () => {
    console.log('[DW] EVENT FAILSAFE: GENERATION_STARTED');
    sendPromptToCore();
});

// Fallback 2: Setting update (triggered by click Send sometimes)
eventSource.on(event_types.SETTINGS_UPDATED, () => {
    // Only check if we are in target chat
    console.log('[DW] EVENT FALLBACK: SETTINGS_UPDATED');
    // sendPromptToCore(); // might be too aggressive, but let's see
});

eventSource.on(event_types.CHAT_CHANGED, () => {
    console.log('[DW] EVENT: CHAT_CHANGED');
    loadState();
    populateCharacterDropdown();
});

// Start
if (document.readyState === 'complete' || document.readyState === 'interactive') {
    init();
} else {
    $(document).ready(init);
}
