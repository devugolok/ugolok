// Фасад транспорта: 31 имя (тест transport-structure): прежние 29, getTransportMachines и transportStatus (диагностика автоматов). Код — в папке
// transport/ (transport-decomposition.md, вариант A «отделы диспетчерской»): что где — transport/README.md.
// Снаружи транспорт берут только отсюда; части транспорта фасад не импортируют.
export { connState, synced, getRelayMembers, ensureConnected, reconnectWithNewSettings, resumeTransport } from "./transport/session.js";
export { publish, publishToContact } from "./transport/outbox-bridge.js";
export { getTransportMachines, transportStatus } from "./transport/supervisor.js";
export { nextLamportTick, receiveLamportTick } from "./transport/lamport.js";
export { fetchInboxRelays, fetchJournalEvents, fetchProfiles, fetchDeviceKeyPackages, fetchOwnKeyPackageAnnounces } from "./transport/queries.js";
export { refreshChannelGrantSubscription, primeNewChannelTopics, refreshChannelContentSubscription } from "./transport/routes/channels.js";
export { refreshGroupMessageSubscription } from "./transport/routes/chat.js";
export { refreshLiveProfileSubscription, refreshLiveContactListSubscription, refreshOutgoingPeerListSubscription } from "./transport/routes/profiles.js";
export { fetchDiscoveryProfiles, refreshLiveDiscoverySubscription, isDiscoveryExpiryTimerActive } from "./transport/routes/discovery.js";
export { refreshFileShareGrantSubscription, refreshFileSubtreeOpSubscription } from "./transport/routes/files.js";
export { syncMirroredHistory, refreshLiveMirrorSubscription } from "./transport/routes/mirror.js";
