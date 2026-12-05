# Tu servidor

«Tu servidor» no es una segunda copia del sitio de Ugolok. La aplicación es la misma. Los mensajes, los archivos, las llamadas y las notificaciones pueden ir a tu máquina.

Dos textos. El corto dice qué es esto. El largo dice cómo se instala el servidor en esta versión.

## Si solo quieres entenderlo

Se puede usar Ugolok por los servidores oficiales o poner el tuyo. El sitio y la aplicación siguen igual. En tu máquina corren los servicios de mensajes, archivos, llamadas y notificaciones.

El código de emparejamiento lo imprime el instalador de tu servidor. Lo pegas en una versión que ya tenga este «servidor propio». No abras la aplicación de siempre en ugolok.tech para emparejar hasta que este paquete esté en una versión publicada: la oficial sigue siendo 0.0.47 y no lo incluye. La interfaz no cambia. En esta versión, después del emparejamiento, los mensajes, los archivos, las llamadas y las notificaciones van por tu servidor. La aplicación rellena sola las direcciones del relay y de los archivos. Un emparejamiento hecho con una versión anterior no se muda solo: hay que pegar el código otra vez cuando la aplicación y el servidor ya sean esta versión.

Los archivos que subes después del emparejamiento están en el disco de tu servidor. El almacén oficial de Ugolok sigue: lo usa el Ugolok oficial.

En la dirección de tu servidor no hay un sitio de Ugolok aparte. Un 404, o una página que no es Ugolok, está previsto. El servidor no está roto.

### Si el sitio oficial deja de abrirse

El servidor guarda los mensajes y los archivos que ya pasan por él. La aplicación del navegador se sigue abriendo desde el sitio oficial. Si bloquean justo ese sitio, la versión web puede no abrirse, aunque tu servidor esté vivo. Una aplicación ya instalada en el teléfono tiene más posibilidades: la carcasa ya está contigo y los datos van a tu servidor.

Ten el servidor en tu propio dominio, no como subdominio del sitio oficial. Si cortan toda la zona `ugolok.tech`, nombres como `something.ugolok.tech` pueden caer con ella.

Con la gente que también está unida a este servidor hablas en él. Para hablar como siempre con la gente del Ugolok oficial y de otros servidores, los servidores tienen que estar enlazados. Eso se llama federación. La federación no sustituye la aplicación si el sitio no abre. Esta instalación no enciende la federación.

## Si instalas el servidor tú

Hay un solo comando. Pones tu dominio y la IP pública. El script no entra en el panel donde compraste el dominio y no crea los registros DNS. El servidor de mensajes no se compila en la máquina: se descargan imágenes listas. Las notificaciones las levanta `agent/compose/setup-push.sh`: ntfy y tu puente de push, sin Google y sin webhooks.

### Qué hace falta antes

- Una máquina en internet con IP pública (un VPS). Sistema Ubuntu o Debian, amd64.
- Tu dominio, no bajo `ugolok.tech`.
- Acceso al panel donde compraste ese dominio.
- Tres nombres en esa IP: el propio dominio, `relay.<dominio>` y `files.<dominio>`.

Una IP pelada no sustituye un dominio. El certificado de la conexión segura se emite para un nombre. Una dirección pelada recibe un certificado autofirmado, y la aplicación, sobre todo en Android, suele responder «Failed to fetch».

Un servidor solo con IP no está hecho. Hace falta tu dominio, no de la zona `ugolok.tech`.

Antes de los paquetes y de las imágenes, el instalador mira la máquina. Si MemTotal no pasa de 512 MiB o queda libre menos de 1859795 KiB, se detiene en ruso y no instala nada. 512 MiB es el tope de un solo Blossom en la prueba de aceptación con un archivo de 300 MiB, no una norma del producto ni el tamaño de la isla. 1859795 KiB es la suma del 05.12.2026: capas únicas de las imágenes oficiales, Go 1.26.5, paquetes de Docker y una copia del repositorio. Es el tamaño de los archivos, no una promesa de cuánta conversación cabe. El script no mira el número de núcleos.

### 1. Escribe el DNS

En el panel del registrador crea tres registros A. Todos apuntan a la IP pública de tu VPS:

- el propio dominio, por ejemplo `example.com`;
- el nombre de los mensajes, `relay.example.com`;
- el nombre de los archivos, `files.example.com`.

En lugar de `example.com`, pon tu dominio. No hagas un nombre para una copia del sitio: el sitio no está en el servidor.

Los registros tienen que ser DNS-only: nube gris, sin proxy. La nube naranja u otro proxy cambia la dirección. No basta con que el dominio resuelva. Cada uno de los tres nombres debe responder con la IP pública de tu VPS, no con la de un proxy.

Espera a que los registros apunten al servidor. A menudo son minutos, a veces horas. El instalador comprueba los tres nombres antes de pedir el certificado. Si alguno no mira a la IP indicada, el script se detiene y dice qué líneas crear. El certificado no se pide en ese momento. Lanzas el mismo comando otra vez cuando el DNS ya está bien.

### 2. Lanza la instalación

Si pide una contraseña, es el sudo del servidor, no una contraseña de Ugolok.

Un comando. Pon tu dominio y tu IP pública:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

El script toma el código de los servicios del espejo abierto `github.com/devugolok/ugolok`, rama `dev`. El sitio de Ugolok no se instala en el servidor.

Si el repositorio ya está en la máquina, `sudo ./agent/install.sh` desde su raíz hace lo mismo. El script pregunta el dominio y la IP si no los pasaste.

Después, lo que faltaba en el comando, el script lo pregunta en texto claro:

- el dominio que compraste, sin `https://`;
- la IP pública del panel del VPS;
- la clave pública de quien pone el servidor. Es la clave larga de Ugolok: Perfil, bloque «Tu identificador». No es una contraseña ni la frase de recuperación. No escribas la clave secreta. El campo puede quedar vacío. Mientras esté vacío, el canal «Problemas y soluciones» no aparece.

El script instala los programas que faltan, entre ellos Docker. Descarga las imágenes listas de mensajes y archivos, no las compila. Luego setup-push levanta las notificaciones. En pantalla sale un código de emparejamiento. Si se fue hacia arriba, la misma línea está en el diario del servicio:

```bash
journalctl -u ugolok-agent
```

Por fuera, el agente está en tu dominio, puerto 443, con un certificado normal. El puerto 8443 solo escucha dentro del servidor, para el proxy. No abras `https://IP:8443` en el navegador ni aceptes el aviso de un certificado autofirmado. Si abres `https://example.com` y ves 404, así está pensado.

Si el cortafuegos del VPS está activo, abre para las llamadas `3478/tcp`, `3478/udp` y UDP `49152–65535`.

### 3. Conecta la aplicación

No abras la aplicación de siempre en ugolok.tech hasta que este paquete esté en una versión publicada: allí sigue la 0.0.47. Hace falta una versión que ya tenga el «servidor propio». No abras la dirección de tu servidor como sitio.

Ajustes → Red → «Tu servidor». Pega el código de emparejamiento y conecta.

Después del emparejamiento, la aplicación enciende el relay para lectura y escritura (`wss://relay.example.com`), deja activo el almacén de archivos (`https://files.example.com`), pide las llamadas a tu TURN y registra las notificaciones en `https://relay.example.com/push`. No escribes estas direcciones a mano. Si el servidor no envió una dirección, la pantalla muestra dónde pegarla.

Desconectar quita de las listas de Red las direcciones de relay y de archivos que la aplicación añadió sola, y devuelve el servidor de archivos anterior. Una dirección que ya habías puesto en la lista se queda. La configuración del servidor en sí no cambia.

### 4. Qué sigue

Los mensajes nuevos van por tu relay. Los archivos nuevos se escriben en tu servidor. Las llamadas de esta versión van por tu coturn. Las notificaciones de mensajes nuevos van por tu puente.

Si el sitio oficial deja de abrirse, el servidor sigue. El cliente tiene que abrirse en algún sitio. Una aplicación ya instalada es el camino más seguro. Hablar con la gente del Ugolok oficial y de otros servidores es la federación. Esta instalación no la enciende y no sustituye la aplicación si el sitio no abre.
