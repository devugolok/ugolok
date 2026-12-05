# Il tuo server

«Il tuo server» non è una seconda copia del sito di Ugolok. L’applicazione resta la stessa. Messaggi, file, chiamate e notifiche possono andare sulla tua macchina.

Due testi. Quello breve dice che cos’è. Quello lungo dice come si installa il server in questa versione.

## Se vuoi solo capire

Si può usare Ugolok attraverso i server ufficiali, oppure mettere il proprio. Il sito e l’applicazione restano gli stessi. Sulla tua macchina girano i servizi di messaggi, file, chiamate e notifiche.

Il codice di accoppiamento lo stampa l’installatore sul tuo server. Lo incolli in una versione che ha già questo «server tuo». Non aprire l’applicazione di sempre su ugolok.tech per accoppiarti finché questo pacchetto non è in un rilascio: quello ufficiale è ancora 0.0.47 e non lo contiene. L’interfaccia resta la stessa. In questa versione, dopo l’accoppiamento, messaggi, file, chiamate e notifiche passano dal tuo server. L’applicazione scrive da sola gli indirizzi del relay e dei file. Un accoppiamento fatto con una versione precedente non si sposta da solo: incolla di nuovo il codice quando applicazione e server sono già questa versione.

I file che carichi dopo l’accoppiamento stanno sul disco del tuo server. L’archivio ufficiale di Ugolok resta: lo usa l’Ugolok ufficiale.

All’indirizzo del tuo server non c’è un sito Ugolok a parte. Un 404, o una pagina che non è Ugolok, è previsto. Il server non è rotto.

### Se il sito ufficiale non si apre

Il server tiene i messaggi e i file che già passano da lui. L’applicazione nel browser si apre ancora dal sito ufficiale. Se bloccano proprio quel sito, la versione web può non aprirsi, anche se il tuo server è vivo. Un’applicazione già installata sul telefono ha più possibilità: il guscio è già da te e i dati vanno al tuo server.

Tieni il server sul tuo dominio, non come sottodominio del sito ufficiale. Se tagliano tutta la zona `ugolok.tech`, nomi come `something.ugolok.tech` possono sparire con lei.

Con le persone collegate anche a questo server parli lì. Per parlare come al solito con le persone dell’Ugolok ufficiale e di altri server, i server devono essere collegati. Si chiama federazione. La federazione non sostituisce l’applicazione se il sito non si apre. Questa installazione non accende la federazione.

## Se installi il server tu

C’è un solo comando. Ci metti il tuo dominio e l’IP pubblico. Lo script non entra nel pannello dove hai comprato il dominio e non crea i record DNS. Il server dei messaggi non si compila sulla macchina: si scaricano immagini pronte. Le notifiche le avvia `agent/compose/setup-push.sh`: ntfy e il tuo ponte push, senza Google e senza webhook.

### Che cosa serve prima

- Una macchina su internet con IP pubblico (un VPS). Sistema Ubuntu o Debian, amd64.
- Il tuo dominio, non sotto `ugolok.tech`.
- L’accesso al pannello dove hai comprato quel dominio.
- Tre nomi su quell’IP: il dominio stesso, `relay.<dominio>` e `files.<dominio>`.

Un IP nudo non sostituisce un dominio. Il certificato della connessione sicura viene emesso per un nome. Un indirizzo nudo riceve un certificato autofirmato, e l’applicazione, soprattutto su Android, risponde spesso «Failed to fetch».

Un server solo con IP non è fatto. Serve il tuo dominio, non nella zona `ugolok.tech`.

Prima dei pacchetti e delle immagini, l’installatore guarda la macchina. Se MemTotal non supera 512 MiB o se liberi restano meno di 1859795 KiB, si ferma in russo e non installa nulla. 512 MiB è il tetto di un solo Blossom nella prova di accettazione con un file da 300 MiB, non una norma del prodotto e non la dimensione dell’isola. 1859795 KiB è la somma del 05.12.2026: strati unici delle immagini ufficiali, Go 1.26.5, pacchetti Docker e una copia del repository. È la dimensione dei file, non una promessa su quanta conversazione ci sta. Lo script non controlla il numero di core.

### 1. Scrivi il DNS

Nel pannello del registrar crea tre record A. Tutti puntano all’IP pubblico del tuo VPS:

- il dominio stesso, per esempio `example.com`;
- il nome dei messaggi, `relay.example.com`;
- il nome dei file, `files.example.com`.

Al posto di `example.com` metti il tuo dominio. Non creare un nome per una copia del sito: il sito non sta sul server.

I record devono essere DNS-only: nuvola grigia, senza proxy. Una nuvola arancione o un altro proxy sostituisce l’indirizzo. Non basta che il dominio si risolva. Ciascuno dei tre nomi deve rispondere con l’IP pubblico del tuo VPS, non con quello di un proxy.

Aspetta che i record puntino al server. Spesso sono minuti, a volte ore. L’installatore controlla i tre nomi prima di chiedere il certificato. Se uno non guarda l’IP indicato, lo script si ferma e dice quali righe creare. Il certificato in quel momento non viene chiesto. Lanci di nuovo lo stesso comando quando il DNS è a posto.

### 2. Avvia l’installazione

Se chiede una password, è il sudo del server, non una password di Ugolok.

Un comando. Metti il tuo dominio e l’IP pubblico:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

Lo script prende il codice dei servizi dallo specchio aperto `github.com/devugolok/ugolok`, ramo `dev`. Il sito di Ugolok non viene installato sul server.

Se il repository è già sulla macchina, `sudo ./agent/install.sh` dalla sua radice fa la stessa cosa. Lo script chiede dominio e IP se non li hai passati.

Poi, per ciò che mancava nel comando, lo script chiede in testo chiaro:

- il dominio che hai comprato, senza `https://`;
- l’IP pubblico del pannello del VPS;
- la chiave pubblica di chi mette il server. È la chiave lunga di Ugolok: Profilo, blocco «Il tuo identificatore». Non è una password né la frase di recupero. Non scrivere la chiave segreta. Il campo può restare vuoto. Finché è vuoto, il canale «Problemi e soluzioni» non compare.

Lo script installa i programmi che mancano, tra cui Docker. Scarica le immagini pronte di messaggi e file, non le compila. Poi setup-push avvia le notifiche. Sullo schermo compare un codice di accoppiamento. Se è salito in alto, la stessa riga è nel giornale del servizio:

```bash
journalctl -u ugolok-agent
```

Da fuori l’agente è sul tuo dominio, porta 443, con un certificato ordinario. La porta 8443 ascolta solo dentro il server, per il proxy. Non aprire `https://IP:8443` nel browser e non accettare l’avviso di un certificato autofirmato. Se apri `https://example.com` e vedi 404, è voluto.

Se il firewall del VPS è acceso, per le chiamate apri `3478/tcp`, `3478/udp` e UDP `49152–65535`.

### 3. Collega l’applicazione

Non aprire l’applicazione di sempre su ugolok.tech finché questo pacchetto non è in un rilascio: lì c’è ancora la 0.0.47. Serve una versione che abbia già questo «server tuo». Non aprire l’indirizzo del tuo server come sito.

Impostazioni → Rete → «Il tuo server». Incolla il codice di accoppiamento e connetti.

Dopo l’accoppiamento l’applicazione accende il relay in lettura e scrittura (`wss://relay.example.com`), rende attivo l’archivio dei file (`https://files.example.com`), chiede le chiamate al tuo TURN e registra le notifiche su `https://relay.example.com/push`. Non scrivi questi indirizzi a mano. Se il server non ha mandato un indirizzo, lo schermo mostra dove incollarlo.

Lo scollegamento toglie dagli elenchi Rete gli indirizzi di relay e file che l’app ha aggiunto da sola, e riporta il server file precedente. Un indirizzo che avevi già messo nell’elenco resta. Le impostazioni sul server stesso non cambiano.

### 4. Dopo

I messaggi nuovi passano dal tuo relay. I file nuovi si scrivono sul tuo server. Le chiamate di questa versione passano dal tuo coturn. Le notifiche dei messaggi nuovi passano dal tuo ponte.

Se il sito ufficiale non si apre più, il server continua. Il client deve comunque aprirsi da qualche parte. Un’applicazione già installata è la strada più sicura. Parlare con le persone dell’Ugolok ufficiale e di altri server è la federazione. Questa installazione non la accende e non sostituisce l’applicazione se il sito non si apre.
