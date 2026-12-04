// Реестр kind-номеров событий — начат этапом Rooms, ТОЛЬКО для новых kind
// (перенос существующих локальных _KIND-констант — отдельная задача,
// см. CONTRACTS.md "kind-registry.js + room-events.js"). Эфемерные,
// 20000-29999, не пересекаются с занятыми 20075/20078/22242/24242 (AUDIT.md §1.3).
// 20078 — эфемерное присутствие сессии (session-presence.js), в этот реестр
// комнат не входит.
export const ROOM_ANNOUNCE_KIND = 29001;
export const ROOM_PROBE_KIND = 29002;
export const ROOM_PRESENCE_KIND = 29003;
export const ROOM_CHAT_KIND = 29004;
// Этап 3 — открытый режим (ROOMS-MATH §1.2): указатель на suffix под тегом
// h=hDisc, а не h=hTopic (см. room-events.js).
export const ROOM_POINTER_KIND = 29005;
