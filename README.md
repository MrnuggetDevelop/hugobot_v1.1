# HugoSMP Bot Launcher

Multi-Account-Dashboard und zentraler Mineflayer-Host für Minecraft Java 1.21.11. Jeder Bot läuft ohne Minecraft-Grafik in einem eigenen Node.js-Prozess. Der Browser ist nur ein Client; Schließen des Browsers stoppt die Bots nicht.

## Windows starten

### Fertiges Windows-Release

Für den normalen Betrieb auf einem anderen Windows-PC nimm das Windows-ZIP oder den per-user Installer aus einem GitHub Release. Das ZIP enthält Node.js, die Produktionsabhängigkeiten und das fertige Dashboard; es muss vollständig entpackt werden. Starte danach `Start.bat`. Node.js oder npm müssen auf diesem PC nicht separat installiert sein. `Restart.bat` und `Stop.bat` verwenden dieselbe mitgelieferte Laufzeit.

### Start aus einem GitHub-Quellcode-Klon

Für die Quellcode-Version braucht Windows Node.js 22.13 oder neuer samt npm. Öffne den Projektordner und starte `CheckAndStart.bat`. Das Skript prüft Node.js, npm, Python und die Visual Studio C++ Build Tools und ruft danach `Start.bat` auf. Python und C++ Build Tools werden benötigt, wenn npm ein natives Paket wie `better-sqlite3` lokal kompilieren muss. Bei fehlenden Voraussetzungen zeigt der Prüfer eine Meldung an.

Du kannst auch `Start.bat` direkt ausführen. Es installiert fehlende npm-Abhängigkeiten und baut das Dashboard. Für Entwicklungsarbeit gibt es zusätzlich `npm run dev`.

`Launcher.bat` ist der gemeinsame Befehlsstarter hinter den drei Bedien-Dateien: `Start.bat` ruft `Launcher.bat start`, `Stop.bat` ruft `Launcher.bat stop` und `Restart.bat` ruft `Launcher.bat restart` auf. Du musst `Launcher.bat` normalerweise nicht selbst öffnen.

Nach erfolgreichem Start öffnet sich das Dashboard unter `http://127.0.0.1:3000`. Falls der Browser stattdessen eine Suche zeigt, gib diese vollständige Adresse direkt in die Adressleiste ein. Der Launcher prüft die Backend-Bereitschaft, bevor er den Browser öffnet.

Das ZIP und der Installer enthalten keine WireGuard-Installation oder VPN-Profile. Wenn ein PC WireGuard-Tunnel verwenden soll, installiere WireGuard dort separat von der [offiziellen WireGuard-Downloadseite](https://www.wireguard.com/install/) und importiere die jeweilige `.conf`-Datei im Network Manager. Tunnelprofile und Microsoft-Token-Caches sind lokal und werden nicht zwischen Geräten kopiert. Melde Microsoft-Accounts auf jedem Gerät erneut an.

### VPN-Notfall-Stopp

`EmergencyStopVPN.bat` startet den Notfall-Stopp für Windows-VPN-Verbindungen. Windows fragt nach Administratorrechten. Das Skript trennt erkannte WireGuard-, OpenVPN- und Windows-RAS-VPN-Verbindungen. Es deaktiviert keine WLAN- oder Ethernet-Adapter. Verwende es, wenn eine VPN-Verbindung den Internetzugang unterbricht; alle getrennten VPN-Tunnel müssen anschließend bei Bedarf neu verbunden werden.

Für den normalen Betrieb werden Windows-Installer und portable Builds unter **GitHub Releases** erzeugt, sobald ein `v*`-Tag gepusht wird. Der Windows-Installer bringt eine geprüfte Node.js-Laufzeit mit. Die Installation erfolgt pro Windows-Benutzer und löscht bei einer Aktualisierung oder Deinstallation keine Accounts, Tokens oder Datenbank aus `%LOCALAPPDATA%`.

## Ersten Owner-Zugang und Microsoft-Accounts

Beim ersten Aufruf erstellst du ein Owner-Konto mit Benutzername und mindestens 12 Zeichen langem Zugangscode. Microsoft-Zugangsdaten werden nie im Dashboard abgefragt. Für jeden Minecraft-Account wird Microsofts Gerätecode-Flow verwendet:

1. **Account hinzufügen → Add Microsoft Account**. Die offizielle Microsoft-Anmeldeseite öffnet sich und das Dashboard zeigt den Gerätecode.
2. Den Code bei Microsoft eingeben. `prismarine-auth` führt Microsoft-, Xbox Live-, XSTS- und Minecraft-Services-Anmeldung aus und liest das Java-Profil aus.
3. Nach erfolgreicher Anmeldung speichert der Launcher UUID und Profilnamen in SQLite; Token-Caches bleiben verschlüsselt. Danach kannst du den Bot starten.
4. Nach dem vollständigen Minecraft-Spawn sendet der Bot `/afk` und zählt AFK-Zeit erst nach erkennbarer Serverbestätigung.

Der voreingestellte Server ist `hugosmp.net:25565`. Host und Port sind unter **Einstellungen** änderbar. Mineflayer läuft headless; es wird kein Client-Rendering gestartet und keine AFK-Schutzumgehung implementiert.

## Benutzer, Geräte und Rollen

Der Owner kann Admins, Operatoren und Viewer einladen. Einladungen verfallen nach 24 Stunden und werden nur als Hash gespeichert. Neue Browsergeräte bleiben ohne Zugriff, bis Owner oder Admin sie freigibt. Sitzungen verwenden `HttpOnly`, `SameSite=Strict` Cookies und werden bei Gerätewiderruf beendet.

- **Owner/Admin:** Accounts und Einstellungen verwalten sowie alle Bots steuern. Nur der Owner darf Plugins installieren oder deren Fähigkeiten freigeben.
- **Operator:** Nur die pro Account freigegebenen Bots lesen, starten oder stoppen.
- **Viewer:** Nur ausdrücklich freigegebene Accounts ansehen.

Logs und Aktionen werden je Account bzw. Benutzer protokolliert. Tokens, Kennwörter, Einladungscodes und Bot-Anmeldecodes werden nicht in Audit-Logs geschrieben. Ein Access Key ist kein Ersatz für Benutzerkonto, Gerätefreigabe und Account-Berechtigungen.

## Mehrere Geräte und Remote-Hosting

Die Bots laufen auf dem Gerät, auf dem das Backend gestartet wurde. Mehrere Browser auf Windows 10/11 oder auf anderen Clients verbinden sich mit demselben Backend. Für einen Linux-Server gelten dieselben Voraussetzungen (Node.js 22.13+); Browserclients können Windows, Linux oder macOS verwenden.

Remote-Bindung ist standardmäßig gesperrt. Für direkten HTTPS-Betrieb setze in einer `.env` im Projektordner mindestens:

```dotenv
PORT=3000
BIND_ADDRESS=0.0.0.0
ENABLE_REMOTE=true
PUBLIC_ORIGIN=https://bots.example.net:3000
TLS_CERT_FILE=/etc/letsencrypt/live/bots.example.net/fullchain.pem
TLS_KEY_FILE=/etc/letsencrypt/live/bots.example.net/privkey.pem
```

`PUBLIC_ORIGIN` muss auf den Host und Port zeigen, den Browserclients tatsächlich verwenden. Das Backend terminiert TLS direkt und vertraut keinen Proxy-Headern. Öffne den Port nur mit einer passenden Firewallregel. Ersetze Beispielhostname und Zertifikatpfade durch deine echten Werte. Ist TLS unvollständig, startet das Backend im Remote-Modus nicht.

Bei der ersten Remote-Einrichtung zeigt `Start.bat` (bzw. der Linux-Launcher) zusätzlich einen einmaligen Owner-Einrichtungsschlüssel an. Gib ihn nur auf der ersten Setup-Seite zusammen mit einem neuen Owner-Zugangscode ein. Der Schlüssel wird danach gelöscht und allein gewährt er keinen Dashboard- oder Bot-Zugriff.

## Daten und Verschlüsselung

Standarddatenpfad: `%LOCALAPPDATA%\HugoSMP-AFK-Manager` unter Windows, `${XDG_DATA_HOME:-~/.local/share}/HugoSMP-AFK-Manager` unter Linux. `HUGO_DATA_DIR` kann ihn überschreiben.

- SQLite enthält Account-Metadaten, Teamfreigaben, Sitzungs-Hashes, Audit- und individuelle Bot-Logs.
- Microsoft-Token-Caches werden unter Windows per DPAPI (`CurrentUser`) geschützt. Linux verwendet AES-256-GCM mit einem zufällig erzeugten Schlüssel im privaten Datenordner; optional lässt sich `APP_TOKEN_ENCRYPTION_KEY` als 64-stelliger Hexwert verwalten.
- Passwörter werden mit scrypt und individuellem Salt gehasht. Session- und Gerätegeheimnisse liegen nur gehasht in SQLite.
- Windows nutzt Dateisystem-ACLs des aktuellen Benutzers; Linux-Datenordner und Schlüsseldateien werden mit restriktiven Rechten angelegt.

Für Linux-Backups müssen SQLite-Datenbank und `token-encryption.key` gemeinsam gesichert werden. Ohne den Schlüssel sind vorhandene Microsoft-Tokens nicht wiederherstellbar. Beim Wechsel zwischen Geräten sollten Token-Caches erneut über Microsoft authentifiziert werden.

## Plugins

Der Plugin Manager kann GitHub-Releases aus dem Topic `hugosmp-plugin` suchen, verifizieren, installieren, aktivieren, deaktivieren, aktualisieren, deinstallieren und pro Plugin protokollieren. Releases brauchen `hugo-plugin.json`, `hugo-plugin.zip` und eine Ed25519-Signatur `hugo-plugin.sig`. Versions- und SemVer-Abhängigkeiten werden geprüft. Automatische Updates blockieren bei einem geänderten Publisher-Schlüssel oder neuen Berechtigungen.

Kategorien: `NETWORK`, `COMMUNITY`, `MANAGEMENT`. Die Kategorie `NETWORK` steht für Netzwerk-Erweiterungen. Die lokale Tunnelverwaltung für WireGuard und OpenVPN ist bereits als Owner-geschützte Core-Seite enthalten und benötigt kein separat installiertes Plugin. Unter Windows können aktive VPN-Profile einem Minecraft-Account zugewiesen werden; ein lokaler Relay bindet die Minecraft-Verbindung an den ausgewählten VPN-Adapter. Konfigurationen werden lokal kopiert; Windows kann beim Verbinden oder Trennen die UAC-Freigabe anzeigen. Details und Grenzen stehen in [docs/network-routing.md](docs/network-routing.md).

Die öffentliche API, das Manifest und das Release-Signaturformat sind in [docs/plugin-api.md](docs/plugin-api.md) dokumentiert. Ein lauffähiges Beispiel liegt in `plugins/examples/community-hello`. Signiere Plugin-Releases mit `scripts/sign-plugin-release.js` und bewahre den privaten Publisher-Schlüssel offline auf.

Plugins laufen in eigenen Prozessen und erhalten nur einzeln bestätigte API-Berechtigungen. Node.js' Permission Model ist eine zusätzliche Begrenzung, aber keine Sicherheitsgrenze gegen absichtlich bösartigen Code. Eine gültige Signatur bestätigt Identität und Unverändertheit, nicht Vertrauenswürdigkeit. Installiere nur Erweiterungen, deren Quellcode und Publisher du geprüft hast.

## Releases, Builds und Updates

GitHub Actions prüfen Syntax und Produktionsbuild, erzeugen einen Windows-Installer/ZIP sowie einen Linux-Tarball und veröffentlichen diese für Git-Tags `v*`. GitHub Releases können unter **Einstellungen** über `owner/repository` geprüft werden. Der Release-Link öffnet das Installationspaket; die Installation wird bewusst durch den Benutzer gestartet, damit laufende Bots nicht ohne sichtbare Neustartentscheidung beendet werden.

Bei zukünftigen Schemaänderungen bleiben vorhandene SQLite-Tabellen erhalten. Migrationen erweitern das Schema und erhalten Accounts, AFK-Zeiten, Logs und verschlüsselte Microsoft-Caches. Der Start über `Start.bat` prüft die tatsächliche Backend-Bereitschaft, bevor er das Dashboard öffnet.

## Entwickeln und prüfen

```powershell
npm ci
npm run check
npm run build
npm start
```

Das Backend bindet ohne Remote-Konfiguration ausschließlich an `127.0.0.1:3000`. Im Entwicklerbetrieb startet `npm run dev` das API-Backend und Vite auf `127.0.0.1:5173`.

Ein echter Minecraft-Login hängt von einer interaktiven Microsoft-Gerätecode-Bestätigung und Erreichbarkeit von `hugosmp.net` ab. Beim automatisierten Qualitätstest werden keine echten Microsoft-Zugangsdaten verwendet.
