# Your own server

“Your own server” is not a second copy of the Ugolok website. The app stays the same. Messages, files, calls, and notifications can go to your machine.

Two texts follow. The short one is for anyone who just wants to know what this is. The step-by-step one is for someone setting the server up. The steps describe this build.

## If you are only curious

You can use Ugolok through the official servers, or you can run your own. The site and the app stay the same. Your machine runs the services that carry messages, files, calls, and notifications.

The installer on your server prints a pairing code. Paste it in a build that already has this “Your own server”. Do not open the ordinary app at ugolok.tech for pairing until this package is in a release: the official release is still 0.0.47, and it does not include this package. The interface stays the same. In this build, after pairing, messages, files, calls, and notifications go through your server. The app fills in the relay and file addresses itself. A pairing made by an older build does not move over by itself: paste the code again when both the app and the server are this build.

Files you upload after pairing sit on your server’s disk. Ugolok’s official file store stays in place: the official Ugolok still uses it.

There is no separate Ugolok website at your server’s address. A 404, or a page that is not Ugolok, is expected. The server is not broken.

### If the official site becomes unreachable

The server keeps the messages and files that already go through it. The browser app still opens from the official site. If that site is blocked, the web version may not open, even while your server is up. An app already installed on a phone has a better chance: the shell is already on the device, and the data goes to your server.

Keep the server on your own domain, not as a subdomain of the official site. If the whole `ugolok.tech` zone is blocked, names like `something.ugolok.tech` can go down with it.

You talk on this server with people who are connected to it too. Talking with people on the official Ugolok and on other servers, the way you do now, needs the servers to be linked. That link is called federation. Federation does not stand in for the app when the site will not open. This install does not turn federation on.

## If you are setting the server up

There is one command. You put your domain and public IP in it. The script cannot open the panel where you bought the domain, and it does not create DNS records. The message server is not compiled on the machine: ready images are downloaded. Notifications are started by `agent/compose/setup-push.sh`: ntfy and your own push bridge, without Google and without webhooks.

### What you need first

- A computer on the internet with a public IP (a VPS). The system is Ubuntu or Debian, amd64: an ordinary 64-bit server.
- Your own domain, not under `ugolok.tech`.
- Access to the panel where that domain was bought.
- Three names on that IP: the domain itself, `relay.<domain>`, and `files.<domain>`.

A bare IP is not a stand-in for a domain. The certificate for a secure connection is issued to a name. A bare address gets a self-signed certificate, and the app, especially on Android, often answers “Failed to fetch”.

A server that has only an IP is not implemented. You need your own domain, not in the `ugolok.tech` zone.

Before packages and before images, the installer checks the machine. If MemTotal is not above 512 MiB, or if free disk is below 1859795 KiB, it stops in Russian and installs nothing. 512 MiB is the cap of one Blossom in the acceptance run of a 300 MiB file, not a product rule and not the size of the island. 1859795 KiB is the 05.12.2026 sum of the unique layers of the official images, Go 1.26.5, the Docker packages, and a copy of the repository. That is the size of the files, not a promise about how much conversation will fit. The script does not check the number of cores.

### 1. Set DNS

In the registrar’s panel, create three A records. All of them point at your VPS public IP:

- the domain itself, for example `example.com`;
- the name for messages, `relay.example.com`;
- the name for files, `files.example.com`.

Use your domain instead of `example.com`. Do not add a name for a copy of the website: the server does not host the site.

The records must be DNS-only: grey cloud, no proxy. An orange cloud or any other proxy swaps the address. It is not enough that the domain resolves. Each of the three names must answer with your VPS public IP, not a proxy address.

Wait until the records point at the server. That is often minutes, sometimes hours. The installer checks the three names before it asks for a certificate. If any name does not point at the IP you gave, the script stops and tells you which lines to create. The certificate is not requested yet. Run the same command again when DNS already points the right way.

### 2. Run the install

If a password is asked, it is sudo on the server, not an Ugolok password.

One command. Put in your domain and public IP:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

The script takes the service code from the public mirror `github.com/devugolok/ugolok`, branch `dev`. The Ugolok website is not installed on the server.

If the repository is already on the machine, `sudo ./agent/install.sh` from its root does the same thing. The script asks for the domain and IP when you did not pass them.

Then, for anything missing from the command, the script asks in plain text:

- the domain you bought, without `https://`;
- the public IP from the VPS panel;
- the public key of the person who runs the server. That is the long key in Ugolok: Profile, the “Your identifier” block. It is not a password and not the recovery phrase. Do not type the secret key. You can leave the field empty and fill it later. While it is empty, the “Problems and solutions” channel does not appear.

The script installs the missing programs, including Docker. It downloads ready images for messages and files instead of building them. Then setup-push starts notifications. A pairing code appears on the screen. If it scrolled away, the same line is in the service log:

```bash
journalctl -u ugolok-agent
```

From the outside the agent is on your domain, port 443, with an ordinary certificate. Port 8443 is only inside the server, for the proxy. Do not open `https://IP:8443` in a browser, and do not accept a warning about a self-signed certificate. If you open `https://example.com` and see 404, that is expected.

If the VPS firewall is on, open `3478/tcp`, `3478/udp`, and UDP `49152–65535` for calls.

### 3. Connect the app

Do not open the ordinary app at ugolok.tech until this package is in a release: that site is still version 0.0.47. You need a build that already has “Your own server”. Do not open your server’s address as a website.

Settings → Network → “Your own server”. Paste the pairing code and press Connect.

After pairing, the app turns the relay on for read and write (`wss://relay.example.com`), makes the file store active (`https://files.example.com`), asks your own TURN for calls, and registers notifications at `https://relay.example.com/push`. You do not type these addresses by hand. If the server did not send an address, the screen shows where to paste it.

Disconnect removes from the Network lists the relay and file addresses the app added itself, and brings back the previous file server. An address you put on the list earlier stays. Settings on the server itself do not change.

### 4. What happens next

New messages go through your relay. New files are written on your server. Calls in this build go through your coturn. Notifications of new messages go through your bridge.

If the official site becomes unreachable, the server keeps working. The client still has to open from somewhere. An app that is already installed is the safer path. Talking with people on the official Ugolok and on other servers is federation. This install does not turn it on, and it does not replace the app when the site will not open.
