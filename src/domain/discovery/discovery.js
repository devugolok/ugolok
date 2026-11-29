import { sign } from '../../core/crypto/sign.js';
import { db } from '../../core/store/database.js';
import { listOwnedChannels } from '../content/channel.js';
import { requirePublishOk } from "../messaging/chat.js";
import { enqueue } from "../../core/store/outbox.js";
import { getProfile } from "../../core/crypto/keystore.js";
import { discoveryExpiryProblem } from "./discovery-expiry.js";

export const DISCOVERY_KIND = 30073;
export const DISCOVERY_DURATIONS = [600, 3600, 86400];
export const DISCOVERY_BIO_MAX_LENGTH = 300;
export const DISCOVERY_NAME_MAX_LENGTH = 100;
export const DISCOVERY_DESCRIPTION_MAX_LENGTH = 300;
export const DISCOVERY_RULES_MAX_LENGTH = 600;

export function buildDiscoveryEvent(privKey, { visible, showChannels, channels, showRules, visibleUntil, bio }, createdAt = Math.floor(Date.now() / 1000)) {
    if (visible && (!Number.isFinite(visibleUntil) || visibleUntil <= createdAt)) {
        throw new Error('visibleUntil обязателен и должен быть в будущем относительно createdAt при visible: true');
    }
    const truncatedBio = (typeof bio === 'string' ? bio : '').slice(0, DISCOVERY_BIO_MAX_LENGTH);
    const cleanChannels = (Array.isArray(channels) ? channels : []).map((c) => ({
        id: c.id,
        name: (typeof c.name === 'string' ? c.name : '').slice(0, DISCOVERY_NAME_MAX_LENGTH),
        description: (typeof c.description === 'string' ? c.description : '').slice(0, DISCOVERY_DESCRIPTION_MAX_LENGTH),
        rules: showRules ? (typeof c.rules === 'string' ? c.rules : '').slice(0, DISCOVERY_RULES_MAX_LENGTH) : '',
    }));
    const tags = [['d', 'discovery']];
    if (visible) {
        tags.push(['expiration', String(visibleUntil)]);
    }
    return sign({
        kind: DISCOVERY_KIND,
        tags,
        created_at: createdAt,
        content: JSON.stringify({ visible, visibleUntil, showChannels: !!showChannels, showRules: !!showRules, channels: cleanChannels, bio: truncatedBio })
    }, privKey);
}

export function parseDiscoveryEvent(event) {
    const parsed = JSON.parse(event.content);
    const visible = !!parsed.visible;
    let visibleUntil;
    if (visible) {
        visibleUntil = Number(parsed.visibleUntil);
        if (!Number.isFinite(visibleUntil) || visibleUntil <= 0) {
            throw new Error('visibleUntil обязателен при visible: true');
        }
        // То же правило, что у write-policy реле (discovery-expiry.js): чужое
        // реле без нашего плагина не должно протащить карточку на годы.
        const problem = discoveryExpiryProblem(event);
        if (problem) {
            throw new Error(`карточка с недопустимым сроком видимости: ${problem}`);
        }
    } else {
        visibleUntil = Number(parsed.visibleUntil) || 0;
    }
    const bio = (typeof parsed.bio === 'string' ? parsed.bio : '').slice(0, DISCOVERY_BIO_MAX_LENGTH);
    return {
        visible,
        showChannels: !!parsed.showChannels,
        showRules: !!parsed.showRules,
        channels: Array.isArray(parsed.channels) ?
            parsed.channels
                .filter(c => c && typeof c === 'object' && typeof c.id === 'string'
                    && typeof c.name === 'string' && typeof c.description === 'string')
                .map(c => ({
                    id: c.id,
                    name: c.name.slice(0, DISCOVERY_NAME_MAX_LENGTH),
                    description: c.description.slice(0, DISCOVERY_DESCRIPTION_MAX_LENGTH),
                    rules: typeof c.rules === 'string' ? c.rules.slice(0, DISCOVERY_RULES_MAX_LENGTH) : '',
                }))
            : [],
        visibleUntil,
        bio
    };
}

export async function loadDiscoverySettings(ownerPubkey) {
    const row = await db.table("discoverySettings").get(ownerPubkey);
    return row ? {
        visible: row.visible,
        showChannels: row.showChannels,
        channelIds: row.channelIds,
        showBio: row.showBio ?? true,
        showRules: row.showRules ?? false,
        visibleUntil: row.visibleUntil
    } : {
        visible: false,
        showChannels: false,
        channelIds: [],
        showBio: true,
        showRules: false,
        visibleUntil: 0
    };
}

export async function publishDiscoverySettings(ownerPubkey, privKey, dbKey, { visible, showChannels, channelIds, showBio, showRules, visibleUntil }, publish) {
    // Найдено адверсарной живой проверкой (T5) — быстрое "включить" ->
    // "Скрыть сейчас" в пределах ОДНОЙ секунды даёт два kind:30073 с
    // одинаковым Math.floor(Date.now()/1000): strfry (параметризованно-
    // заменяемое событие, NIP-01) отклоняет второе как "не строго новее".
    // lastCreatedAt — служебное поле, НЕ часть контракта loadDiscoverySettings.
    const previous = await db.table("discoverySettings").get(ownerPubkey);
    const createdAt = Math.max(Math.floor(Date.now() / 1000), (previous?.lastCreatedAt ?? 0) + 1);

    // CONTRACTS.md §DISCOVERY-REDESIGN, D5 — снимок каналов протухает: если
    // канал удалён владельцем, его id не должен продолжать мусорить в
    // локальном channelIds (раньше фильтровался только состав события, не
    // локальная копия).
    const owned = await listOwnedChannels(ownerPubkey, dbKey);
    const ownedIds = new Set(owned.map((c) => c.id));
    const cleanChannelIds = channelIds.filter((id) => ownedIds.has(id));

    await db.table("discoverySettings").put({ ownerPubkey, visible, showChannels, channelIds: cleanChannelIds, showBio, showRules, visibleUntil, lastCreatedAt: createdAt });

    let channels = [];
    let bio = '';
    if (visible) {
        channels = showChannels
            ? owned.filter((c) => cleanChannelIds.includes(c.id)).map((c) => ({ id: c.id, name: c.name, description: c.description, rules: c.rules }))
            : [];
        if (showBio) {
            try {
                bio = (await getProfile(ownerPubkey)).bio;
            } catch {
                // аккаунта в keystore нет (не должно происходить в реальности) — bio остаётся ''
            }
        }
    }

    // CONTRACTS.md §DISCOVERY-REDESIGN, D1 — при visible:false в СОБЫТИЕ уходит
    // надгробие (bio/channels/showChannels/showRules пустые, visibleUntil:0), а
    // ЛОКАЛЬНАЯ строка выше уже сохранила то, что реально передал вызывающий код —
    // настройки пользователя (какие каналы отмечены, showBio/showRules) не
    // сбрасываются от выключения, сбрасывается только то, что уходит наружу на реле.
    const event = buildDiscoveryEvent(
        privKey,
        {
            visible,
            showChannels: visible && showChannels,
            channels,
            showRules: visible && showRules,
            visibleUntil: visible ? visibleUntil : 0,
            bio,
        },
        createdAt,
    );

    try {
        await requirePublishOk(publish, event);
    } catch (e) {
        await enqueue(event, dbKey);
        throw e;
    }
}

// CONTRACTS.md §DISCOVERY, T5 — автоистечение в UI: событие с visible:false
// публиковать не нужно (expiration + фильтр читателя уже прячут карточку),
// локальный флаг только чтобы переключатель у ВЛАДЕЛЬЦА не показывал
// "включено" с истёкшим сроком до следующего явного действия.
export async function markDiscoveryExpired(ownerPubkey) {
    await db.table("discoverySettings").update(ownerPubkey, { visible: false });
}

// Сколько карточек снимок может вернуть и всё ещё считаться полным: strfry
// режет ответ по maxFilterLimit (500 по умолчанию). Ближе к пределу «нет в
// снимке» уже не значит «нет на реле».
export const DISCOVERY_SNAPSHOT_COMPLETE_MAX = 450;

// Снимок полный, только когда читаем ровно с одного реле: инвариант П4
// (relay-pool.js) считает финальным ПЕРВЫЙ EOSE, и при двух read-реле
// карточки медленного реле в снимок не попадают (регрессия T3 — тогда
// удаление по снимку стирало весь кэш). Соединение без getMembers — одно реле.
export function isCompleteDiscoverySnapshot(connection, events) {
    if (!Array.isArray(events) || events.length >= DISCOVERY_SNAPSHOT_COMPLETE_MAX) return false;
    const members = typeof connection?.getMembers === "function" ? connection.getMembers() : null;
    if (!members) return true;
    return members.filter((m) => m.read).length === 1;
}

// Чистая функция: что положить в кэш discoveryProfiles и что из него убрать.
// - по каждому автору берётся самое новое событие;
// - валидное и не старее кэша — put (скрывающее тоже: visible:false прячет);
// - невалидное (в т.ч. срок дальше суток) и не старее кэша — старая карточка
//   этого автора удаляется: на реле её уже заменило это событие;
// - complete — снимок полный: карточки авторов, которых в нём нет, удаляются
//   (событие удалено с реле или истекло по NIP-40).
export function planDiscoverySnapshot(cachedRows, events, { complete = false } = {}) {
    const cached = new Map((cachedRows ?? []).map((r) => [r.pubkey, r]));
    const latest = new Map();
    for (const event of events ?? []) {
        if (!event || typeof event.pubkey !== "string" || event.kind !== DISCOVERY_KIND) continue;
        const prev = latest.get(event.pubkey);
        if (!prev || event.created_at > prev.created_at) latest.set(event.pubkey, event);
    }
    const puts = [];
    const deletes = [];
    for (const [pubkey, event] of latest) {
        const row = cached.get(pubkey);
        if (row && Number(row.updatedAt) > event.created_at) continue;
        try {
            puts.push({ pubkey, ...parseDiscoveryEvent(event), updatedAt: event.created_at });
        } catch {
            if (row) deletes.push(pubkey);
        }
    }
    if (complete) {
        for (const pubkey of cached.keys()) {
            if (!latest.has(pubkey)) deletes.push(pubkey);
        }
    }
    return { puts, deletes };
}

export async function applyDiscoveryPlan({ puts, deletes }) {
    if (puts.length > 0) await db.table("discoveryProfiles").bulkPut(puts);
    if (deletes.length > 0) await db.table("discoveryProfiles").bulkDelete(deletes);
    return puts.length > 0 || deletes.length > 0;
}
