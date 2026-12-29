# Files written by the real programs

Made in December 2026 in a throw-away Debian 13 container, by using the windows of the programs. All names, hosts, keys and passwords are made up. Tests: `src/import/realFiles.test.ts`, `src/connection/puttyKey.test.ts`, `src/integration/lab-import.test.ts`.

| File | Written by |
|---|---|
| `keys/*.ppk`, `keys/*.pub` | puttygen 0.83 (Debian package `putty-tools` 0.83-3). `locked`, `argon2i` and `argon2d` files: passphrase `fixture pass` |
| `putty/putty.reg` | PuTTY 0.83 for Windows, built from the Debian source package and run with Wine 10.0; `reg export` of Wine. Settings of the terminal window are cut out |
| `putty/putty-ru.reg`, `putty/putty-ja.reg` | the same with the Windows code pages 1251 (Russian) and 932 (Japanese); settings are cut out of the second |
| `putty/unix/*` | PuTTY 0.83 for Linux (Debian package `putty`) |
| `winscp/WinSCP.ini` | WinSCP 6.5.5 (`/ini=`), run with Wine 10.0 |
| `winscp/winscp.reg`, `winscp/reg-query.txt` | WinSCP 6.5.5 with the registry as its storage; `reg export` and `reg query` of Wine |
| `filezilla/sitemanager.xml`, `filezilla/FileZilla-export.xml` | FileZilla 3.68.1 for Linux: the Site Manager, and File > Export |
