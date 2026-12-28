const KEY = 'npc_buildup';
const ctx = () => SillyTavern.getContext();

const examples = [{
    id: 'mana_curse',
    npc: 'Mira',
    description: 'Mira, an adult adventurer, is cursed: desire builds up and drains her mana until relieved by sex.',
    floor: 0, max: 100, gain: 8,
    triggers: ['spell', 'mana'], bonus: 8,
    stages: [
        { at: 30, behavior: 'She is a little restless and distractible.' },
        { at: 60, behavior: 'Her spells are weaker. She is flirtatious and impatient, and hides fatigue.' },
        { at: 85, behavior: 'She is drained, struggles to focus, and can barely cast.' },
    ],
    coping: [{ at: 60, do: 'She meditates or takes a mana tonic to buy time.', relief: 20 }],
    resolution: {
        do: 'She takes the initiative to find a willing adult partner, without waiting to be asked.',
        done: 'Mira has had sex in the story.',
    },
}, {
    id: 'medication',
    npc: 'Tomas',
    description: 'Tomas has a chronic illness that needs regular medicine.',
    floor: 0, max: 60, gain: 5,
    triggers: [], bonus: 0,
    stages: [{ at: 30, behavior: 'He is pale and his hands shake slightly.' }],
    coping: [{ at: 30, do: 'He sits down and rests.', relief: 10 }],
    resolution: { do: 'He gets out his medicine and takes it.', done: 'Tomas has swallowed his medicine.' },
}];

function settings() {
    const all = ctx().extensionSettings;
    all[KEY] ??= {};
    all[KEY].conditions ??= structuredClone(examples);
    return all[KEY];
}

let fromBooks = [];

const isValid = c => c && c.id && c.npc && c.resolution?.do && c.resolution?.done
    && [c.floor, c.max, c.gain, c.bonus ?? 0].every(Number.isFinite);

// Entries titled "[CONDITION] ..." in the chat's or a character's lorebook
async function loadBooks() {
    const { chatMetadata, characters, characterId, groupId, groups, loadWorldInfo } = ctx();
    const members = groupId
        ? (groups.find(g => g.id === groupId)?.members ?? []).map(a => characters.find(c => c.avatar === a))
        : [characters[characterId]];
    const books = new Set([...members.map(m => m?.data?.extensions?.world), chatMetadata.world_info]);

    const found = [];
    for (const book of books) {
        if (!book) continue;
        const data = await loadWorldInfo(book);
        for (const entry of Object.values(data?.entries ?? {})) {
            if (!entry.comment?.startsWith('[CONDITION]')) continue;
            try {
                found.push(parseEntry(entry.content));
            } catch (error) {
                toastr.warning(`${entry.comment}: ${error.message}`, 'NPC Build-up');
            }
        }
    }
    fromBooks = found;
}

// A lorebook condition replaces a panel one with the same id and NPC
const allConditions = () => [
    ...settings().conditions.filter(c => !fromBooks.some(b => b.id === c.id && b.npc === c.npc)),
    ...fromBooks,
];

const keyOf = c => `${c.npc}:${c.id}`;

// Is the NPC named (whole word) in any of these messages?
function present(c, messages) {
    const names = [c.npc, ...(c.aliases ?? [])].map(n => SillyTavern.libs.lodash.escapeRegExp(n));
    const re = new RegExp(`(?<![\\p{L}\\p{N}])(${names.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
    return messages.some(m => !m.is_system && re.test(m.mes));
}

// Every narrator reply counts as time passing, whether or not the NPC is in it.
// Recalculated from the chat, so swipes and deletions stay in sync.
function levelFor(c, messages) {
    let level = c.floor;
    messages.forEach((m, i) => {
        if (m.is_system || m.is_user) return;
        const verdict = m.extra?.[KEY]?.[keyOf(c)];
        if (verdict === 'RESOLVED') { level = c.floor; return; }
        const scene = messages.slice(Math.max(0, i - 1), i + 1);
        const text = scene.map(x => x.mes).join(' ').toLowerCase();
        level += c.gain;
        if (present(c, scene) && (c.triggers ?? []).some(w => text.includes(w.toLowerCase()))) level += c.bonus;
        if (verdict === 'EASED') level -= Math.max(0, ...(c.coping ?? []).map(x => x.relief));
        level = Math.max(c.floor, Math.min(level, c.max));
    });
    return level;
}

function promptFor(c, level, onScene) {
    const full = level >= c.max;
    if (!onScene && !full) return '';
    const stage = [...(c.stages ?? [])].sort((a, b) => a.at - b.at).filter(s => level >= s.at).at(-1);
    const coping = (c.coping ?? []).filter(x => level >= x.at);
    const lines = [`Character: ${c.npc}. ${c.description}`];
    if (!onScene) lines.push(`${c.npc} is elsewhere. When it fits the story, show what they do about this: ${c.resolution.do}`);
    else {
        if (stage) lines.push(`${c.npc}'s current behavior: ${stage.behavior}`);
        if (full) lines.push(`${c.npc} can no longer put this off and acts now: ${c.resolution.do}`);
        else if (coping.length) lines.push(`If the scene allows, ${c.npc} does this unprompted: ${coping.map(x => x.do).join(' ')}`);
    }
    return `[${lines.join('\n')}]`;
}

const inject = text => ctx().setExtensionPrompt(KEY, text, 1, 1, false, 0);

let active = false; // true while a new NPC reply is being generated

globalThis.npcBuildupInterceptor = async function (_chat, _size, _abort, type) {
    inject('');
    active = !['quiet', 'impersonate'].includes(type);
    if (!active) return;
    await loadBooks();
    let history = ctx().chat;
    if (type === 'swipe' && !history.at(-1)?.is_user) history = history.slice(0, -1);
    inject(allConditions().map(c => promptFor(c, levelFor(c, history), present(c, history.slice(-4)))).filter(Boolean).join('\n'));
};

// A separate request asks the model what actually happened
async function judge(c, scene) {
    const answer = await ctx().generateRaw({
        systemPrompt: 'You classify story events. Reply with one word only: RESOLVED, EASED or NONE.',
        prompt: `Scene:\n${scene}\n\nJudge only the character ${c.npc}.\nRESOLVED: this is now true: ${c.resolution.done}\n`
            + `EASED: not resolved, but this happened: ${(c.coping ?? []).map(x => x.do).join(' ') || 'nothing applies'}\n`
            + 'NONE: neither. Plans, wishes and offers do not count.',
    });
    return String(answer).toUpperCase().match(/RESOLVED|EASED|NONE/g)?.at(-1) ?? 'NONE';
}

async function onReply(id) {
    const { chat } = ctx();
    const message = chat[id];
    if (!active || !message || message.is_user) return refresh();
    active = false;
    const swipeId = message.swipe_id;
    const previous = chat[id - 1]?.is_user ? `${chat[id - 1].name}: ${chat[id - 1].mes}\n` : '';
    const verdicts = {};
    for (const c of allConditions()) {
        const recent = chat.slice(Math.max(0, id - 3), id + 1);
        if (!present(c, recent) || levelFor(c, chat.slice(0, id)) <= c.floor) continue;
        try {
            verdicts[keyOf(c)] = await judge(c, `${previous}${message.mes}`);
        } catch (error) {
            console.error('[NPC Build-up] check failed', error);
        }
    }
    // Stop if the chat or swipe changed while we were waiting
    if (ctx().chat[id] !== message || message.swipe_id !== swipeId) return;
    message.extra = { ...message.extra, [KEY]: verdicts };
    const swipe = message.swipe_info?.[swipeId];
    if (swipe) swipe.extra = { ...swipe.extra, [KEY]: verdicts };
    await ctx().saveChat();
    refresh();
}

function refresh() {
    $('#npcb_level').text(allConditions()
        .map(c => `${c.npc} / ${c.id}: ${levelFor(c, ctx().chat)} of ${c.max}`).join('\n'));
}

const FIELDS = [
    ['npc', 'NPC', 'Character name'], ['aliases', 'Aliases', 'Other names, separated by commas'],
    ['id', 'Name', 'Condition name'], ['description', 'Description', 'What is the condition?'],
    ['max', 'Full at', 'Full at (points)'], ['gain', 'Gain', 'Points added each turn'],
    ['floor', 'Floor', 'Points after it is resolved'],
    ['triggers', 'Triggers', 'Words that speed it up, separated by commas'], ['bonus', 'Bonus', 'Extra points for those words'],
    ['stages', 'Stage', 'Behavior changes, one per line: points | what shows'],
    ['coping', 'Coping', 'Holding it off, one per line: from points | points removed | what they do'],
    ['do', 'At maximum', 'What they do when it is full'], ['done', 'Resolved when', 'What must happen for it to be resolved'],
];
const list = text => String(text ?? '').split(',').map(x => x.trim()).filter(Boolean);
const rows = text => String(text ?? '').split('\n').filter(x => x.trim()).map(x => x.split('|').map(p => p.trim()));

// Plain form values -> condition
function build(v) {
    const c = {
        npc: v.npc?.trim(), id: v.id?.trim(), aliases: list(v.aliases), description: v.description?.trim() ?? '',
        floor: Number(v.floor || 0), max: Number(v.max || 100), gain: Number(v.gain || 5),
        bonus: Number(v.bonus || 0), triggers: list(v.triggers),
        stages: rows(v.stages).map(([at, ...t]) => ({ at: Number(at), behavior: t.join(' ') })),
        coping: rows(v.coping).map(([at, relief, ...t]) => ({ at: Number(at), relief: Number(relief), do: t.join(' ') })),
        resolution: { do: v.do?.trim(), done: v.done?.trim() },
    };
    if (!isValid(c)) throw new Error('Fill in character, condition name, what happens at maximum and when it is resolved. Point fields take numbers only.');
    if (c.stages.some(s => !Number.isFinite(s.at) || !s.behavior) || c.coping.some(x => !Number.isFinite(x.at) || !Number.isFinite(x.relief) || !x.do)) {
        throw new Error('Check the lines with | in them.');
    }
    return c;
}

// Condition -> plain form values
const unbuild = c => c ? {
    ...c, ...c.resolution,
    aliases: (c.aliases ?? []).join(', '), triggers: (c.triggers ?? []).join(', '),
    stages: (c.stages ?? []).map(s => `${s.at} | ${s.behavior}`).join('\n'),
    coping: (c.coping ?? []).map(x => `${x.at} | ${x.relief} | ${x.do}`).join('\n'),
} : { floor: 0, max: 100, gain: 5, bonus: 0 };

// Lorebook text: "Label: value" lines. Stage and Coping may repeat.
function parseEntry(text) {
    const v = {};
    let key;
    for (const line of text.split('\n')) {
        const [, label, rest] = line.match(/^([^:|]+):(.*)$/) ?? [];
        const field = FIELDS.find(f => f[1].toLowerCase() === label?.trim().toLowerCase());
        if (field) key = field[0];
        if (!key || !line.trim()) continue;
        const value = (field ? rest : line).trim();
        v[key] = v[key] ? `${v[key]}\n${value}` : value;
    }
    return build(v);
}

function buildPanel() {
    const panel = $(`<div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header"><b>NPC Build-up</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
        <div class="inline-drawer-content">
        <div id="npcb_level" style="white-space:pre-line"></div>
        <label>Condition to edit</label><select class="text_pole"></select>
        <div class="fields"></div>
        <div class="menu_button save">Save</div><div class="menu_button delete">Delete</div></div></div>`);
    const inputs = {};
    for (const [key, , title] of FIELDS) {
        const long = ['description', 'stages', 'coping', 'do', 'done'].includes(key);
        inputs[key] = $(long ? '<textarea rows="3">' : '<input>').addClass('text_pole');
        panel.find('.fields').append($('<label>').text(title), inputs[key]);
    }
    const select = panel.find('select');
    const show = () => {
        const values = unbuild(settings().conditions[select.val()]);
        for (const [key] of FIELDS) inputs[key].val(values[key] ?? '');
    };
    const fill = index => {
        select.empty();
        settings().conditions.forEach((c, i) => select.append($('<option>').val(i).text(`${c.npc}: ${c.id}`)));
        select.append($('<option>').val(-1).text('+ New condition'));
        select.val(index);
        show();
    };
    const store = index => {
        ctx().saveSettingsDebounced();
        fill(index);
        refresh();
    };
    select.on('change', show);
    panel.find('.save').on('click', () => {
        try {
            const c = build(Object.fromEntries(FIELDS.map(([key]) => [key, inputs[key].val()])));
            const all = settings().conditions;
            const index = Number(select.val()) < 0 ? all.length : Number(select.val());
            all[index] = c;
            store(index);
            toastr.success('Saved');
        } catch (error) {
            toastr.error(error.message);
        }
    });
    panel.find('.delete').on('click', async () => {
        const index = Number(select.val());
        if (index < 0 || !await ctx().Popup.show.confirm('Delete condition', 'Delete this condition?')) return;
        settings().conditions.splice(index, 1);
        store(-1);
    });
    $('#extensions_settings2').append(panel);
    fill(settings().conditions.length ? 0 : -1);
    refresh();
}

const reload = () => loadBooks().then(refresh);
eventSource.on(event_types.APP_READY, () => { buildPanel(); reload(); });
eventSource.on(event_types.CHAT_CHANGED, reload);
eventSource.on(event_types.WORLDINFO_UPDATED, reload);
eventSource.on(event_types.MESSAGE_RECEIVED, onReply);
for (const name of ['MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED']) {
    eventSource.on(event_types[name], () => setTimeout(refresh, 0));
}
