# Kendi sunucunuz

«Kendi sunucunuz» Ugolok sitesinin ikinci bir kopyası değildir. Uygulama aynı kalır. İletiler, dosyalar, aramalar ve bildirimler kendi makinenize gidebilir.

Aşağıda iki metin var. Kısa olan, bunun ne olduğunu merak eden içindir. Adım adım olan, sunucuyu kuran içindir. Adımlar bu sürümü anlatır.

## Yalnızca meraklıysanız

Ugolok resmi sunucular üzerinden kullanılabilir ya da kendinizinkini kurabilirsiniz. Site ve uygulama aynı kalır. Makinenizde iletilerin, dosyaların, aramaların ve bildirimlerin geçtiği hizmetler çalışır.

Eşleştirme kodunu sunucunuzdaki kurucu basar. Bu «kendi sunucun» zaten olan bir sürüme yapıştırırsınız. Paket bir sürüme girene kadar ugolok.tech’teki her zamanki uygulamayı bunun için açmayın: resmi sürüm hâlâ 0.0.47 ve bu paketi içermiyor. Arayüz aynı kalır. Bu sürümde eşleştirmeden sonra iletiler, dosyalar, aramalar ve bildirimler kendi sunucunuzdan gider. Relay ve dosya adreslerini uygulama kendisi yazar. Eski bir sürümün yaptığı eşleştirme kendiliğinden taşınmaz: uygulama da sunucu da bu sürüm olduktan sonra kodu yeniden yapıştırın.

Eşleştirmeden sonra yüklediğiniz dosyalar sunucunuzun diskindedir. Ugolok’un resmi dosya deposu durur: resmi Ugolok onu kullanmaya devam eder.

Kendi sunucunuzun adresinde ayrı bir Ugolok sitesi yoktur. Tarayıcı 404 hatası ya da Ugolok olmayan bir sayfa gösterirse, böyle tasarlanmıştır. Bu bir arıza değildir.

### Resmi site erişilemez olursa

Sunucu, üzerinden giden iletileri ve dosyaları tutmaya devam eder. Tarayıcıdaki uygulama hâlâ resmi siteden açılır. Kapatılan tam olarak o siteyse, kendi sunucunuz ayakta olsa da web sürümü açılmayabilir. Telefona çoktan kurulmuş uygulamada şans daha yüksektir: kabuk aygıttadır, veriler kendi sunucunuza gider.

Sunucuyu kendi alan adınızda tutun, resmi sitenin alt alanı olarak değil. `ugolok.tech` bölgesinin tamamı kesilirse `something.ugolok.tech` gibi adlar da onunla birlikte kaybolabilir.

Bu sunucuya da bağlı olan insanlarla orada konuşursunuz. Resmi Ugolok’taki ve buna benzer başka sunuculardaki insanlarla her zamanki gibi yazışmak için sunucuların birbirine bağlı olması gerekir. Buna federasyon denir. Federasyon, site açılmadığında uygulamanın yerine geçmez. Bu kurulum federasyonu kendisi açmaz.

## Sunucuyu kendiniz kuruyorsanız

Tek bir komut. İçine kendi alan adınızı ve genel IP’nizi yazarsınız. Betik, alan adının alındığı panele girmez ve DNS kayıtlarını kendisi oluşturmaz. İleti sunucusu makinede derlenmez: hazır kalıplar indirilir. Bildirimleri `agent/compose/setup-push.sh` kaldırır: ntfy ve kendi push köprünüz, Google olmadan ve web kancaları olmadan.

### Önceden gerekenler

- Genel IP’si olan, internetteki bir bilgisayar (VPS). Sistem Ubuntu ya da Debian, işlemci amd64: sıradan bir 64 bit sunucu.
- `ugolok.tech` altında olmayan kendi alan adınız.
- Bu alan adının alındığı panele erişim.
- Bu IP’ye bakan üç ad: alan adının kendisi, `relay.<alan adı>` ve `files.<alan adı>`.

Çıplak bir IP, alan adının yerine geçmez. Güvenli bağlantı sertifikası bir ada verilir. Çıplak adreste sertifika kendinden imzalıdır ve uygulama, özellikle Android’de, çoğu zaman «Failed to fetch» der.

Yalnızca IP ile sunucu yapılmış değil. `ugolok.tech` bölgesinden olmayan kendi alan adınız gerekir.

Paketlerden ve kalıplardan önce kurucu makineye bakar. MemTotal 512 MiB’den büyük değilse ya da boş yer 1859795 KiB’den azsa, Rusça durur ve hiçbir şey kurmaz. 512 MiB, 300 MiB’lik dosyanın kabul denemesinde tek bir Blossom’un tavanıdır; ürün kuralı değildir ve adanın boyutu değildir. 1859795 KiB, 05.12.2026 ölçüsünün toplamıdır: resmi kalıpların benzersiz katmanları, Go 1.26.5, Docker paketleri ve deponun kopyası. Bu, dosyaların boyutudur; ne kadar yazışma sığacağının sözü değildir. Betik çekirdek sayısına bakmaz.

### 1. DNS’i yazın

Kayıt şirketinin panelinde üç A kaydı oluşturun. Üçü de VPS’inizin genel IP’sini gösterir:

- alan adının kendisi, örneğin `example.com`;
- iletiler için ad, `relay.example.com`;
- dosyalar için ad, `files.example.com`.

`example.com` yerine kendi alan adınızı yazın. Sitenin kopyası için ayrı bir ad açmayın: sunucuda site yoktur.

Kayıtlar DNS-only olmalı: gri bulut, vekil sunucu yok. Turuncu bulut ve başka bir vekil adresi değiştirir. Alan adının çözülmesi yetmez. Üç adın her biri vekilin adresiyle değil, VPS’inizin genel IP’siyle yanıt vermelidir.

Kayıtlar sunucuyu gösterene kadar bekleyin. Çoğu zaman dakikalar, bazen saatler sürer. Kurucu, sertifika istemeden önce üç adı denetler. Biri bile verdiğiniz IP’ye bakmıyorsa betik durur ve hangi satırların yazılacağını söyler. Sertifika o anda istenmez. DNS doğru yere baktığında aynı komutu yeniden çalıştırırsınız.

### 2. Kurulumu çalıştırın

Parola sorarsa bu, sunucudaki sudo’dur, Ugolok parolası değildir.

Tek komut. Kendi alan adınızı ve genel IP’nizi yazın:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

Hizmetlerin kodunu betik açık ayna `github.com/devugolok/ugolok` üzerinden, `dev` dalından alır. Ugolok sitesi sunucuya kurulmaz.

Depo makinede zaten duruyorsa, kökünden `sudo ./agent/install.sh` aynı işi yapar. Argüman olarak vermediyseniz betik alan adını ve IP’yi sorar.

Sonra, komutta eksik kalanı düz metinle sorar:

- aldığınız alan adı, `https://` olmadan;
- VPS panelindeki genel IP;
- sunucuyu kuran kişinin açık anahtarı. Bu, Ugolok’taki uzun anahtardır: Profil, «Tanımlayıcınız» bloğu. Parola değildir, kurtarma tümcesi de değildir. Gizli anahtar yazılmaz. Alan boş bırakılıp sonra doldurulabilir. Boşken «Sorunlar ve çözümler» kanalı görünmez.

Betik eksik programları kendisi kurar, aralarında Docker vardır. İleti ve dosya için hazır kalıpları indirir, derlemez. Ardından `setup-push` bildirimleri kaldırır. Ekranda eşleştirme kodu olur. Yukarı kaydıysa aynı satır hizmet günlüğündedir:

```bash
journalctl -u ugolok-agent
```

Dışarıdan ajan, sizin alan adınızda, 443 kapısında, sıradan bir sertifikayla açıktır. 8443 kapısı yalnızca sunucunun içinde, vekil için dinler. Tarayıcıda `https://IP:8443` açmanıza ve kendinden imzalı sertifika uyarısını kabul etmenize gerek yoktur. `https://example.com` açıp 404 görürseniz, böyle tasarlanmıştır.

VPS’te güvenlik duvarı açıksa aramalar için `3478/tcp`, `3478/udp` ve UDP `49152–65535` kapılarını açın.

### 3. Uygulamayı bağlayın

Bu paket bir sürüme girene kadar ugolok.tech’teki her zamanki uygulamayı açmayın: orada hâlâ 0.0.47 sürümü var. Bu «kendi sunucun» zaten olan bir sürüm gerekir. Kendi sunucunuzun adresini site gibi açmayın.

Ayarlar → Ağ → «Kendi sunucunuz». Eşleştirme kodunu yapıştırın ve bağlanın.

Eşleştirmeden sonra uygulama relay’i okuma ve yazma için kendisi açar (`wss://relay.example.com`), dosya deposunu etkin yapar (`https://files.example.com`), aramaları kendi TURN’ünden ister ve bildirimleri `https://relay.example.com/push` adresine kaydeder. Bu adresleri elle yazmanız gerekmez. Sunucu bir adres bildirmezse ekran, nereye elle yapıştıracağınızı gösterir.

Bağlantıyı kesmek, uygulamanın kendisinin eklediği relay ve dosya adreslerini Ağ listelerinden çıkarır ve önceki dosya sunucusunu geri getirir. Listeye daha önce kendin yazdığın adres kalır. Sunucunun kendi ayarları değişmez.

### 4. Bundan sonra ne olur

Yeni iletiler sizin relay’inizden gider. Yeni dosyalar sizin sunucunuza yazılır. Bu sürümün aramaları kendi coturn’ünüzden gider. Yeni ileti bildirimleri kendi köprünüzden gider.

Resmi site erişilemez olursa sunucu çalışmaya devam eder. İstemcinin bir yerden açılması gerekir. Çoktan kurulmuş uygulama daha güvenli yoldur. Resmi Ugolok’taki ve başka sunuculardaki insanlarla konuşmak federasyondur. Bu kurulum onu açmaz ve site açılmadığında uygulamanın yerine geçmez.
