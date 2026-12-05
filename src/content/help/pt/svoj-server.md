# O teu servidor

«O teu servidor» não é uma segunda cópia do sítio do Ugolok. A aplicação fica a mesma. Mensagens, ficheiros, chamadas e notificações podem ir para a tua máquina.

Dois textos. O curto diz o que isto é. O longo diz como se instala o servidor nesta versão.

## Se só queres perceber

Podes usar o Ugolok pelos servidores oficiais ou pôr o teu. O sítio e a aplicação continuam iguais. Na tua máquina correm os serviços de mensagens, ficheiros, chamadas e notificações.

O código de emparelhamento imprime-o o instalador do teu servidor. Cola-o numa versão que já tenha este «servidor próprio». Não abras a aplicação habitual em ugolok.tech para emparelhar enquanto este pacote não estiver num lançamento: o oficial ainda é 0.0.47 e não inclui este pacote. A interface fica a mesma. Nesta versão, depois do emparelhamento, mensagens, ficheiros, chamadas e notificações vão pelo teu servidor. A aplicação preenche sozinha os endereços do relay e dos ficheiros. Um emparelhamento feito com uma versão antiga não se muda sozinho: cola o código outra vez quando a aplicação e o servidor já forem esta versão.

Os ficheiros que envias depois do emparelhamento ficam no disco do teu servidor. O armazém oficial do Ugolok fica: o Ugolok oficial continua a usá-lo.

No endereço do teu servidor não há um sítio Ugolok à parte. Um 404, ou uma página que não é o Ugolok, está previsto. O servidor não está avariado.

### Se o sítio oficial deixar de abrir

O servidor guarda as mensagens e os ficheiros que já passam por ele. A aplicação no navegador continua a abrir-se a partir do sítio oficial. Se bloquearem mesmo esse sítio, a versão web pode não abrir, mesmo com o teu servidor vivo. Uma aplicação já instalada no telefone tem mais hipóteses: a casca já está contigo e os dados vão para o teu servidor.

Mantém o servidor no teu próprio domínio, não como subdomínio do sítio oficial. Se cortarem toda a zona `ugolok.tech`, nomes como `something.ugolok.tech` podem cair com ela.

Com as pessoas que também estão ligadas a este servidor falas nele. Para falar como de costume com as pessoas do Ugolok oficial e de outros servidores, os servidores têm de estar ligados. Chama-se federação. A federação não substitui a aplicação se o sítio não abrir. Esta instalação não liga a federação.

## Se instalas o servidor tu

Há um só comando. Metes o teu domínio e o IP público. O script não entra no painel onde compraste o domínio e não cria os registos DNS. O servidor de mensagens não se compila na máquina: descarregam-se imagens prontas. As notificações sobem com `agent/compose/setup-push.sh`: ntfy e a tua ponte de push, sem Google e sem webhooks.

### O que é preciso antes

- Uma máquina na internet com IP público (um VPS). Sistema Ubuntu ou Debian, amd64.
- O teu domínio, não sob `ugolok.tech`.
- Acesso ao painel onde compraste esse domínio.
- Três nomes nesse IP: o próprio domínio, `relay.<domínio>` e `files.<domínio>`.

Um IP nu não substitui um domínio. O certificado da ligação segura é emitido para um nome. Um endereço nu recebe um certificado autoassinado, e a aplicação, sobretudo no Android, responde muitas vezes «Failed to fetch».

Um servidor só com IP não está feito. É preciso o teu domínio, não da zona `ugolok.tech`.

Antes dos pacotes e das imagens, o instalador olha para a máquina. Se MemTotal não for maior que 512 MiB ou se houver menos de 1859795 KiB livres, para em russo e não instala nada. 512 MiB é o tecto de um só Blossom na prova de aceitação com um ficheiro de 300 MiB, não uma norma do produto nem o tamanho da ilha. 1859795 KiB é a soma de 05.12.2026: camadas únicas das imagens oficiais, Go 1.26.5, pacotes Docker e uma cópia do repositório. É o tamanho dos ficheiros, não uma promessa de quanta conversa cabe. O script não verifica o número de núcleos.

### 1. Escreve o DNS

No painel do registrador cria três registos A. Todos apontam para o IP público do teu VPS:

- o próprio domínio, por exemplo `example.com`;
- o nome das mensagens, `relay.example.com`;
- o nome dos ficheiros, `files.example.com`.

Em vez de `example.com`, põe o teu domínio. Não cries um nome para uma cópia do sítio: o sítio não está no servidor.

Os registos têm de ser DNS-only: nuvem cinzenta, sem proxy. A nuvem laranja ou outro proxy troca o endereço. Não basta o domínio resolver. Cada um dos três nomes tem de responder com o IP público do teu VPS, não com o de um proxy.

Espera que os registos apontem para o servidor. Muitas vezes são minutos, às vezes horas. O instalador verifica os três nomes antes de pedir o certificado. Se algum não olhar para o IP indicado, o script pára e diz que linhas criar. O certificado não é pedido nesse momento. Lanças o mesmo comando outra vez quando o DNS já está certo.

### 2. Lança a instalação

Se pedir uma palavra-passe, é o sudo do servidor, não uma palavra-passe do Ugolok.

Um comando. Põe o teu domínio e o IP público:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

O script busca o código dos serviços no espelho aberto `github.com/devugolok/ugolok`, ramo `dev`. O sítio do Ugolok não é instalado no servidor.

Se o repositório já está na máquina, `sudo ./agent/install.sh` a partir da raiz faz o mesmo. O script pergunta o domínio e o IP se não os passaste.

Depois, o que faltava no comando, o script pergunta em texto claro:

- o domínio que compraste, sem `https://`;
- o IP público do painel do VPS;
- a chave pública de quem põe o servidor. É a chave longa do Ugolok: Perfil, bloco «O teu identificador». Não é uma palavra-passe nem a frase de recuperação. Não escrevas a chave secreta. O campo pode ficar vazio. Enquanto estiver vazio, o canal «Problemas e soluções» não aparece.

O script instala os programas em falta, entre eles o Docker. Descarrega as imagens prontas de mensagens e ficheiros, não as compila. Depois o setup-push sobe as notificações. No ecrã aparece um código de emparelhamento. Se subiu, a mesma linha está no diário do serviço:

```bash
journalctl -u ugolok-agent
```

Por fora, o agente está no teu domínio, porta 443, com um certificado normal. A porta 8443 só escuta dentro do servidor, para o proxy. Não abras `https://IP:8443` no navegador nem aceites o aviso de um certificado autoassinado. Se abrires `https://example.com` e vires 404, está pensado assim.

Se a firewall do VPS estiver ligada, abre para as chamadas `3478/tcp`, `3478/udp` e UDP `49152–65535`.

### 3. Liga a aplicação

Não abras a aplicação habitual em ugolok.tech enquanto este pacote não estiver num lançamento: ali ainda está a versão 0.0.47. Precisas de uma versão que já tenha este «servidor próprio». Não abras o endereço do teu servidor como sítio.

Definições → Rede → «O teu servidor». Cola o código de emparelhamento e liga.

Depois do emparelhamento, a aplicação liga o relay para leitura e escrita (`wss://relay.example.com`), torna ativo o armazém de ficheiros (`https://files.example.com`), pede as chamadas ao teu TURN e regista as notificações em `https://relay.example.com/push`. Não escreves estes endereços à mão. Se o servidor não enviou um endereço, o ecrã mostra onde o colar.

Desligar tira das listas Rede os endereços de relay e de ficheiros que a aplicação acrescentou sozinha e traz de volta o servidor de ficheiros anterior. Um endereço que já tinhas posto na lista fica. As definições no próprio servidor não mudam.

### 4. A seguir

As mensagens novas vão pelo teu relay. Os ficheiros novos escrevem-se no teu servidor. As chamadas desta versão vão pelo teu coturn. As notificações de mensagens novas vão pela tua ponte.

Se o sítio oficial deixar de abrir, o servidor continua. O cliente tem de se abrir nalgum sítio. Uma aplicação já instalada é o caminho mais seguro. Falar com as pessoas do Ugolok oficial e de outros servidores é a federação. Esta instalação não a liga e não substitui a aplicação se o sítio não abrir.
