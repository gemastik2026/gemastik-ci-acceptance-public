# Gov-Agent Bojonegoro · GEMASTIK

Gov-Agent membantu warga mencari informasi, mengisi formulir, dan melacak pengajuan
melalui percakapan. Petugas PPID menangani permohonan informasi dan keberatan
melalui dasbor admin.

| Instansi                     | Layanan warga                                                   |
| ---------------------------- | --------------------------------------------------------------- |
| [PPID](systems/ppid)         | Permohonan informasi, keberatan, dan pelacakan status           |
| [Dukcapil](systems/dukcapil) | Akta kelahiran, KTP elektronik, dan pindah domisili             |
| [DPMPTSP](systems/dpmptsp)   | Rekomendasi penelitian, izin reklame, dan izin tenaga kesehatan |

[Mulai lokal](#mulai-lokal) · [Hubungkan instansi](#hubungkan-instansi) · [Alur kontribusi](#alur-kontribusi-dan-ci) · [Arsitektur](#arsitektur) · [Pengujian](#pengujian) · [Produksi](#produksi)

## Mulai lokal

Siapkan Git, [Node.js 22.24.0](.nvmrc), npm 10, Docker Compose yang mendukung
`include` dan `!override`, serta akses SSH ke `ai-server`. Jalankan semua perintah
dari root repositori.

1. **Siapkan konfigurasi.** Jika `.env` belum ada, salin [.env.example](.env.example)
   menjadi `.env`. Ganti kredensial contoh untuk database, penyimpanan, admin,
   dan token instansi.

   - **Instansi** — Gunakan token berbeda sepanjang minimal 32 karakter untuk
     `*_MCP_ACCESS_TOKEN` dan `*_INTEGRATION_TOKEN` di setiap instansi.
   - **AI Plane** — Samakan `LIGHTRAG_SERVICE_TOKEN` dan `LIGHTRAG_SIGNING_SECRET`
     dengan `AI_PLANE_SERVICE_TOKEN` dan `AI_PLANE_SIGNING_SECRET` dari operator.
   - **Platform** — Buat kunci Base64 terpisah untuk `MCP_CREDENTIAL_KEY_BASE64`,
     `GOV_AGENT_ATTACHMENT_KEY`, `GOV_AGENT_COOKIE_HASH_KEY`, dan `LIGHTRAG_WORKSPACE_SECRET`.
     Jalankan perintah berikut sekali per kunci.

   ```sh
   openssl rand -base64 32
   ```

2. **Buka tunnel AI Plane** di terminal pertama dan biarkan tetap berjalan.

   ```sh
   npm run ai:tunnel
   ```

3. **Validasi dan jalankan aplikasi** di terminal kedua. Compose menjalankan
   migrasi dan menyiapkan akun admin awal.

   ```sh
   docker compose -f compose.yml -f compose.dev.yml --env-file .env config -q
   npm run dev
   ```

4. Buka [Gov-Agent](http://localhost:3000) atau [dasbor petugas PPID](http://localhost:5173/admin/login).
   Untuk PPID, gunakan `FIRST_ADMIN_USERNAME` dan `FIRST_ADMIN_PASSWORD`.
   Gunakan `localhost` agar sesuai dengan origin bawaan. Tekan `Ctrl+C` di kedua
   terminal untuk berhenti. Volume data tetap tersimpan.

Untuk menjalankan satu sistem, siapkan `.env` dari contoh di direktori sistemnya,
lalu pilih `npm run dev:platform`, `npm run dev:ppid`, `npm run dev:dukcapil`, atau
`npm run dev:dpmptsp`. Hindari memakai port yang sedang digunakan sistem gabungan.

## Hubungkan instansi

[Masuk sebagai admin](http://localhost:3000/login) dengan `BOOTSTRAP_ADMIN_EMAIL`
dan `BOOTSTRAP_ADMIN_PASSWORD`. Pastikan [instansi](http://localhost:3000/platform/institutions)
pemilik layanan sudah aktif. Di [koneksi MCP](http://localhost:3000/platform/mcp),
pilih instansi dan masukkan alamat internal serta Bearer token `*_MCP_ACCESS_TOKEN`
miliknya. Token `*_INTEGRATION_TOKEN` hanya digunakan di dalam instansi.

| Instansi | Alamat MCP dari container Platform    | Cek dari host                                                                 |
| -------- | ------------------------------------- | ----------------------------------------------------------------------------- |
| PPID     | `http://ppid-mcp-server:8001/mcp`     | [API](http://localhost:8000/api/health) · [MCP](http://localhost:8001/readyz) |
| Dukcapil | `http://dukcapil-mcp-server:8101/mcp` | [API](http://localhost:8100/api/health) · [MCP](http://localhost:8101/readyz) |
| DPMPTSP  | `http://dpmptsp-mcp-server:8201/mcp`  | [API](http://localhost:8200/api/health) · [MCP](http://localhost:8201/readyz) |

Jalankan discovery, periksa layanan yang aktif, lalu pilih **Publikasikan revisi**.
Untuk menguji PPID, ketik **“Saya ingin mengajukan permohonan informasi ke PPID”**
di Gov-Agent. Pastikan agen menawarkan layanan yang sesuai. Pengiriman memerlukan
konfirmasi warga. Jika hasilnya belum pasti, cek status sebelum mengirim ulang.

### Jika layanan belum siap

- **Web gagal terhubung.** Bandingkan [akses melalui web](http://localhost:3000/api/health)
  dengan [API langsung](http://localhost:4000/api/health). Keduanya harus merespons HTTP 200.
- **Layanan instansi tidak muncul.** Periksa kedua tautan di tabel. Jika keduanya
  merespons HTTP 200, periksa token, hasil discovery, dan status publikasi.
- **Fitur AI gagal.** Periksa [LightRAG](http://127.0.0.1:19621/health),
  [Firecrawl](http://127.0.0.1:13002/) dan [model Ollama](http://127.0.0.1:21434/api/tags).
  Jika tunnel terputus, jalankan kembali `npm run ai:tunnel`.

Untuk melihat status dan log, ganti `ppid-mcp-server` dengan nama layanan yang bermasalah.

```sh
docker compose -f compose.yml -f compose.dev.yml --env-file .env ps -a
docker compose -f compose.yml -f compose.dev.yml --env-file .env logs --tail 50 ppid-mcp-server
```

## Alur kontribusi dan CI

`main` adalah branch default dan sumber workflow tepercaya. Semua perubahan rutin
masuk melalui branch `staging`; buat PR dengan target `staging`, bukan `main`.

```sh
gh pr create --base staging --head <branch>
```

Dependabot juga diarahkan ke `staging`. PR biasa langsung ke `main` ditolak;
`main` hanya dimajukan oleh App promosi setelah validasi malam berhasil. Proteksi
`staging` mewajibkan PR mutakhir, riwayat linear, review CODEOWNERS untuk jalur
terlindungi, status `pr-validation`, dan status `trusted-quality-policy`.
Sediakan reviewer berwenang selain pemilik CODEOWNERS agar PR milik CODEOWNER
tetap dapat ditinjau. Perlindungan tag persetujuan serta larangan penghapusan dan
force push dipertahankan.

Seluruh workflow berada di `.github/workflows/` pada repository yang sama.
`nightly.yml` adalah satu-satunya pemanggil berjadwal dan manual; alur
`full-validation.yml`, `ephemeral-staging.yml`, lalu `promote.yml` dirangkai
dengan `needs` melalui `workflow_call` serta input snake_case. Full validation
memakai kode kandidat `S` hanya pada job pemeriksaan dan menjalankan kode
tepercaya dari `M` untuk validasi konteks, kebijakan, dan agregasi hasil.
Tidak ada dispatch silang repo, dua run, atau `secrets: inherit`.

Modul pengendali dan pengujian tetap berada di
[infra/ephemeral-staging](infra/ephemeral-staging). Lingkungan GitHub
`staging-supervisor` baru boleh mengaktifkan `STAGING_ISOLATION_VERIFIED`
setelah uji penerimaan runner dan GPU lulus. Perintah
`node infra/ephemeral-staging/scripts/public-rulesets.ts` menerima
`--promotion-app-id`, `--publisher-app-id`, dan `--actions-app-id` untuk
menghasilkan konfigurasi ruleset publik. Pasang proteksi branch secara
terkoordinasi setelah validasi pada repositori uji satu repo.

Broker supervisor lokal berada di
[scripts/ephemeral-staging](scripts/ephemeral-staging). Empat perintah tetap
pada workflow dijalankan sebagai `node scripts/ephemeral-staging/broker-cli.ts`
dengan nama perintah `staging-broker`, `jit-launcher`, `staging-evidence`, atau
`staging-finalizer`; wrapper di `/opt/gemastik-ephemeral/bin/` harus memanggil
perintah tersebut dengan `GEMASTIK_BROKER_CONFIG` menunjuk konfigurasi mode
`0600`. Contoh konfigurasi ada di
`scripts/ephemeral-staging/broker-config.example.json`. Konfigurasi mengikat
tepat satu repository target (`repository` dan `repositoryId`), path absolut
`stateRoot`, `workRoot`, `controllerRoot`, `adapterModule`, perangkat GPU
eksplisit, `workflowPath`, serta satu sumber kunci penandatangan
(`signingKeyEnv` atau `signingKeyFile`). Broker menolak permintaan yang
melenceng dari kontrak JSON, identitas target, lease atau kunci host yang
kedaluwarsa, dan host yang dikarantina. Bukti staging dan cleanup ditandatangani
HMAC-SHA256 dengan kunci yang sama dengan `SUPERVISOR_SIGNING_KEY`.

`adapterModule` wajib mengekspor `createBrokerAdapter({ config, env })` yang
mengembalikan `{ launcher, supervisor }`. Adapter launcher harus menyediakan VM
penerima JIT sekali pakai tanpa GPU, mount host, cache, socket Docker, kredensial
App, atau LAN produksi; kirim konfigurasi JIT satu kali melalui kanal tetap
dengan `shell: false`, lalu musnahkan VM dengan aman. Adapter supervisor harus
menjalankan preflight kapasitas/karantina/GPU, mendaftarkan pekerja latar
terpisah yang memverifikasi penugasan job lewat API GitHub baca-saja sebelum
mengalokasikan GPU, menjalankan suite tepercaya dari `controllerRoot` tanpa
mengeksekusi shell kandidat, menyediakan bukti staging bertanda tangan, dan
membersihkan seluruh resource run secara idempoten sambil memeriksa path
terlindungi. Tanpa adapter host tersebut broker gagal tertutup; verifikasi
penugasan runner dari GitHub-hosted dan E2E GPU penuh belum dibuktikan
end-to-end. Uji broker dijalankan dengan
`node --test scripts/ephemeral-staging/broker.test.ts`.

Host staging di `ai-server` menjalankan kontroler tepercaya dari commit `M` di
`/opt/gemastik-ephemeral/controller` (termasuk salinan `scripts/staging-suite.ts`,
`scripts/lib/`, dan `config/required-staging-checks.json` dari
`infra/ephemeral-staging/`), konfigurasi broker root-only di
`/etc/gemastik-ephemeral/broker.json` dan `broker.env`, kredensial verifier
host-only di `/etc/gemastik-ephemeral/verifier-app.json` dan `verifier-app.pem`,
serta wrapper empat fixed command dan `ssh-dispatch` di
`/opt/gemastik-ephemeral/bin/`. Dependency Node pengendali dipasang dari
`package-lock.json` commit `M`; mirror kandidat memakai dependency eksternal
dari pengendali tepercaya tetapi membuat ulang seluruh workspace link agar
menunjuk source kandidat `S`. Startup Compose staging memeriksa ulang
kapasitas VRAM GPU runtime dan mengulang sekali setelah cleanup hanya untuk
kegagalan alokasi VRAM yang terdeteksi. Healthcheck PostgreSQL staging
memverifikasi koneksi TCP terautentikasi, dan diagnostik kegagalan disanitasi
serta disimpan di direktori state run sebelum cleanup. Preflight broker menunggu GPU terbatas sebelum menolak, kegagalan provisioning membersihkan runner JIT yatim lalu membatalkan run, dan verifier promosi memakai daftar job wajib kontrak sambil menerima job tambahan berstatus `skipped`. Supervisor SSH memakai akun `gemastik-sv`
dengan forced command, sedangkan runtime GPU memakai Docker rootless terpisah
pada socket Unix `gemastik-rt`. Relay egress dan hasil dipasang dari
`infra/ephemeral-staging/relays/` ke `/opt/gemastik-ephemeral/relays/` dan
`/etc/systemd/system/`.

## Arsitektur

![Alur warga melalui Platform Gov-Agent menuju AI Plane dan server MCP instansi](assets/arsitektur-gov-agent.png)

- [Platform](systems/platform) menghubungkan web Next.js dengan API NestJS,
  PostgreSQL, dan penyimpanan S3. Worker memproses sumber pengetahuan, lampiran,
  dan pengambilan konten web.
- [AI Plane](systems/ai-plane) berjalan terpisah di `ai-server`. Ollama menjalankan
  `gemma4:26b` dan `bge-m3`. MinerU mengekstrak dokumen, LightRAG mencari informasi,
  dan [Firecrawl](systems/ai-plane/compose.firecrawl.yml) mengambil halaman web.
- Setiap instansi mengelola API, data, dokumen, dan server Model Context Protocol
  (MCP) sendiri. [MCP Apps](packages/mcp-apps) menyediakan formulir dan tampilan
  status bersama.

## Pengujian

Untuk pengujian di host, siapkan Python 3.13 dan compiler C++ untuk modul native.
Pasang dependensi dari lockfile, lalu bangun MCP Apps.

```sh
node scripts/ci/strict.ts npm ci --strict-peer-deps --engine-strict --foreground-scripts --include=optional
npm run build --workspace @gemastik/mcp-apps
node scripts/ci/strict.ts python -m pip install --require-hashes -r scripts/requirements-quality.lock -r systems/ai-plane/release/requirements.lock -r systems/ai-plane/requirements.lock
python -m pip check
```

| Tujuan                                  | Perintah                                                                |
| --------------------------------------- | ----------------------------------------------------------------------- |
| Jalankan tes unit atau integrasi        | `npm run test:unit` atau `npm run test:integration`                     |
| Uji alur MCP sampai ke API dan database | `npm run test:ppid-cross-plane` dan `npm run test:instansi-cross-plane` |
| Jalankan pemeriksaan lengkap repositori | `npm run verify`                                                        |

Gunakan database dan indeks terisolasi untuk pengujian. CI memeriksa semua berkas
Python yang terdaftar di Git serta berkas baru yang belum diabaikan. Jalankan
`npm run lint:python`, `npm run format:check:python`, dan `npm run typecheck:python`.
Ruff dan ty memeriksa kode aplikasi, skrip rilis, alat CI, dan tes. Komentar,
docstring, penonaktifan pemeriksaan, dan tes yang dilewati ditolak.
`npm run ci:ai-plane` memerlukan Linux, Docker, Bats, dan libmagic.

`npm run verify:dependencies` memeriksa deklarasi dan integritas lockfile.
`npm run knip` dan `npm run knip:strict` memeriksa penggunaan dependensi npm.
`npm run audit:dependencies` menjalankan audit npm dan pip-audit untuk setiap
lockfile Python. Temuan kerentanan atau kegagalan audit memblokir PR dan validasi
main. Untuk memperbarui lockfile Python dari deklarasi yang dipin, jalankan
`python scripts/regenerate-ai-locks.py` lalu `npm run verify:ai-locks`.

Jalur cepat juga menjalankan pemeriksaan tipe Python untuk perubahan Python. Jalankan `npm run test:ci-python` untuk memastikan Ruff dan ty menolak kode tanpa anotasi, nilai dinamis yang tidak divalidasi, tipe generik tanpa parameter, dan coroutine yang tidak ditunggu. Pytest hanya memuat plugin eksternal yang dipilih secara eksplisit dan menolak konfigurasi atau penanda yang tidak dikenal.

CI menolak peringatan npm, Node.js, pip, dan Python meskipun proses keluar dengan kode nol. Pytest memperlakukan semua kategori peringatan sebagai galat. Konflik peer dependency dan versi engine npm juga memblokir instalasi.

Markdown hanya diizinkan di `README.md` dan `AGENTS.md` pada akar repositori.
Folder lokal `plans/` dan `evidence/` diabaikan Git dan Docker.
Periksa tautan serta nama skrip dengan `npm run verify:docs`.
Gunakan Conventional Commits dalam bahasa Indonesia untuk commit dan PR.

## Produksi

1. Siapkan `.env` khusus produksi dengan kredensial unik, HTTPS, origin yang tepat,
   dan `PLATFORM_MCP_AGGREGATE_DEV=false`. Batasi akses langsung ke API dan
   layanan internal. Jangan aktifkan tes, fixture, mock, atau akun uji.
2. Jalankan `npm run up` untuk Platform dan ketiga instansi dengan [compose.yml](compose.yml).
   Periksa `/api/health` melalui domain web dan pastikan koneksi MCP aktif.
3. Kelola rilis AI Plane secara terpisah melalui [skrip rilis](scripts/ai-plane-release).
   Periksa [model](systems/ai-plane/models.lock.json) dan cadangkan indeks aktif
   sebelum mengganti slot. Gunakan `scripts/ai-plane-release status` dan
   `scripts/ai-plane-release verify` untuk memeriksa rilis.
