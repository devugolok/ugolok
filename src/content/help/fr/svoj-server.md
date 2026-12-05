# Ton serveur

« Ton serveur » n’est pas une deuxième copie du site Ugolok. L’application reste la même. Les messages, les fichiers, les appels et les notifications peuvent aller sur ta machine.

Deux textes. Le court dit ce que c’est. Le long dit comment installer le serveur dans cette version.

## Si tu veux seulement comprendre

On peut utiliser Ugolok par les serveurs officiels, ou poser le sien. Le site et l’application restent les mêmes. Ta machine fait tourner les services des messages, des fichiers, des appels et des notifications.

Le code d’appairage s’affiche sur l’installateur de ton serveur. Tu le colles dans une version qui a déjà ce « serveur à toi ». N’ouvre pas l’application habituelle sur ugolok.tech pour t’appairer tant que ce paquet n’est pas dans une version publiée : la version officielle est encore 0.0.47, et elle ne contient pas ce paquet. L’interface reste la même. Dans cette version, après l’appairage, les messages, les fichiers, les appels et les notifications passent par ton serveur. L’application remplit elle-même les adresses du relais et des fichiers. Un appairage fait avec une ancienne version ne se déplace pas tout seul : colle le code encore une fois quand l’application et le serveur sont cette version.

Les fichiers que tu envoies après l’appairage sont sur le disque de ton serveur. Le stockage officiel d’Ugolok reste : l’Ugolok officiel s’en sert encore.

À l’adresse de ton serveur, il n’y a pas de site Ugolok à part. Une 404, ou une page qui n’est pas Ugolok, est prévue. Le serveur n’est pas en panne.

### Si le site officiel devient inaccessible

Le serveur garde les messages et les fichiers qui passent déjà par lui. L’application dans le navigateur s’ouvre toujours depuis le site officiel. Si l’on bloque justement ce site, la version web peut ne pas s’ouvrir, même si ton serveur vit. Une application déjà installée sur le téléphone a plus de chances : l’enveloppe est déjà chez toi, et les données vont vers ton serveur.

Garde le serveur sur ton propre domaine, pas comme sous-domaine du site officiel. Si l’on coupe toute la zone `ugolok.tech`, des noms comme `something.ugolok.tech` peuvent disparaître avec elle.

Avec les gens qui sont aussi reliés à ce serveur, tu parles dessus. Pour parler comme d’habitude avec les gens de l’Ugolok officiel et d’autres serveurs, les serveurs doivent être liés. On appelle ça la fédération. La fédération ne remplace pas l’application si le site ne s’ouvre pas. Cette installation n’active pas la fédération.

## Si tu installes le serveur toi-même

Une seule commande. Tu y mets ton domaine et l’IP publique. Le script n’ouvre pas le panneau où le domaine a été acheté et ne crée pas les enregistrements DNS. Le serveur de messages n’est pas compilé sur la machine : on télécharge des images prêtes. Les notifications sont lancées par `agent/compose/setup-push.sh` : ntfy et ton pont de push, sans Google et sans webhooks.

### Ce qu’il faut avant

- Une machine sur Internet avec une IP publique (un VPS). Système Ubuntu ou Debian, amd64.
- Ton domaine, pas sous `ugolok.tech`.
- L’accès au panneau où ce domaine a été acheté.
- Trois noms sur cette IP : le domaine lui-même, `relay.<domaine>` et `files.<domaine>`.

Une IP nue ne remplace pas un domaine. Le certificat de la connexion sûre est délivré pour un nom. Une adresse nue reçoit un certificat auto-signé, et l’application, surtout sur Android, répond souvent « Failed to fetch ».

Un serveur avec seulement une IP n’est pas fait. Il faut ton domaine, pas dans la zone `ugolok.tech`.

Avant les paquets et avant les images, l’installateur regarde la machine. Si MemTotal ne dépasse pas 512 Mio ou s’il reste moins de 1859795 Kio libres, il s’arrête en russe et n’installe rien. 512 Mio, c’est le plafond d’un seul Blossom dans l’essai d’acceptation avec un fichier de 300 Mio, pas une norme du produit et pas la taille de l’île. 1859795 Kio est la somme du 05.12.2026 : couches uniques des images officielles, Go 1.26.5, paquets Docker et une copie du dépôt. C’est la taille des fichiers, pas une promesse sur le volume de conversation. Le script ne vérifie pas le nombre de cœurs.

### 1. Écris le DNS

Dans le panneau du registrar, crée trois enregistrements A. Tous pointent vers l’IP publique de ton VPS :

- le domaine lui-même, par exemple `example.com` ;
- le nom des messages, `relay.example.com` ;
- le nom des fichiers, `files.example.com`.

À la place de `example.com`, mets ton domaine. Ne crée pas un nom pour une copie du site : le site n’est pas sur le serveur.

Les enregistrements doivent être DNS-only : nuage gris, sans proxy. Un nuage orange ou un autre proxy remplace l’adresse. Il ne suffit pas que le domaine se résolve. Chacun des trois noms doit répondre avec l’IP publique de ton VPS, pas avec celle d’un proxy.

Attends que les enregistrements visent le serveur. Souvent des minutes, parfois des heures. L’installateur vérifie les trois noms avant de demander un certificat. Si l’un ne vise pas l’IP indiquée, le script s’arrête et dit quelles lignes créer. Le certificat n’est pas demandé à ce moment. Relance la même commande quand le DNS est bon.

### 2. Lance l’installation

Si un mot de passe est demandé, c’est le sudo du serveur, pas un mot de passe Ugolok.

Une commande. Mets ton domaine et ton IP publique :

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

Le script prend le code des services sur le miroir ouvert `github.com/devugolok/ugolok`, branche `dev`. Le site Ugolok n’est pas installé sur le serveur.

Si le dépôt est déjà sur la machine, `sudo ./agent/install.sh` depuis sa racine fait la même chose. Le script demande le domaine et l’IP s’ils n’ont pas été passés.

Ensuite, pour ce qui manquait dans la commande, le script demande en texte clair :

- le domaine acheté, sans `https://` ;
- l’IP publique du panneau du VPS ;
- la clé publique de la personne qui pose le serveur. C’est la longue clé dans Ugolok : Profil, bloc « Ton identifiant ». Ce n’est pas un mot de passe ni la phrase de récupération. Ne saisis pas la clé secrète. Le champ peut rester vide. Tant qu’il est vide, le canal « Problèmes et solutions » n’apparaît pas.

Le script installe les programmes manquants, dont Docker. Il télécharge les images prêtes des messages et des fichiers, il ne les compile pas. Ensuite setup-push lance les notifications. Un code d’appairage s’affiche. S’il est parti vers le haut, la même ligne est dans le journal du service :

```bash
journalctl -u ugolok-agent
```

De l’extérieur, l’agent est sur ton domaine, port 443, avec un certificat ordinaire. Le port 8443 n’écoute qu’à l’intérieur du serveur, pour le proxy. N’ouvre pas `https://IP:8443` dans le navigateur et n’accepte pas l’avertissement d’un certificat auto-signé. Si tu ouvres `https://example.com` et que tu vois 404, c’est voulu.

Si le pare-feu du VPS est actif, ouvre pour les appels `3478/tcp`, `3478/udp` et UDP `49152–65535`.

### 3. Relie l’application

N’ouvre pas l’application habituelle sur ugolok.tech tant que ce paquet n’est pas dans une version publiée : le site est encore en 0.0.47. Il te faut une version qui a déjà ce « serveur à toi ». N’ouvre pas l’adresse de ton serveur comme un site.

Réglages → Réseau → « Ton serveur ». Colle le code d’appairage et connecte.

Après l’appairage, l’application active le relais en lecture et en écriture (`wss://relay.example.com`), rend actif le stockage des fichiers (`https://files.example.com`), demande les appels à ton TURN et enregistre les notifications sur `https://relay.example.com/push`. Tu n’écris pas ces adresses à la main. Si le serveur n’a pas envoyé une adresse, l’écran montre où la coller.

La déconnexion retire des listes Réseau les adresses de relais et de fichiers que l’application a ajoutées elle-même, et ramène le serveur de fichiers précédent. Une adresse que tu avais déjà mise dans la liste reste. Les réglages sur le serveur lui-même ne changent pas.

### 4. Ensuite

Les nouveaux messages passent par ton relais. Les nouveaux fichiers s’écrivent sur ton serveur. Les appels de cette version passent par ton coturn. Les notifications des nouveaux messages passent par ton pont.

Si le site officiel devient inaccessible, le serveur continue. Le client doit quand même s’ouvrir quelque part. Une application déjà installée est le chemin le plus sûr. Parler avec les gens de l’Ugolok officiel et d’autres serveurs, c’est la fédération. Cette installation ne l’active pas, et elle ne remplace pas l’application si le site ne s’ouvre pas.
