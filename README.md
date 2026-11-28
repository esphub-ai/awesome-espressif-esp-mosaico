# Awesome Espressif ESP-Mosaico

EspHub firmware projects for the [Espressif ESP-Mosaico](https://docs.espressif.com/projects/esp-dev-kits/en/latest/esp32s31/esp-mosaico/index.html) (`espressif/esp-mosaico`, ESP32-S31 / 16 MiB Quad Flash), built with ESP-IDF `release-v6.2` and [EspHub SDK](https://github.com/esphub-ai/esphub-sdk).

Every project links `eh_agent` at the tag pinned in `sdk.version` and publishes OTA-ready `app.bin` releases to [EspHub](https://esphub.ai) through the `/v1/projects` API.

## Projects

| Project | Description | EspHub Project ID |
|---|---|---|
| [`hello-world`](projects/hello-world) | Display Hello World and update a counter on touch using GSP | `e0880e56-54cf-4b0c-9bd8-2a79a4b710af` |
| [`mosaico-claw`](projects/mosaico-claw) | Run the ESP-Mosaico factory firmware with Mosaic touch UI, ESP-Claw AI agent runtime, camera, album, weather, and Bluetooth audio | `2d561bf8-84ec-40b9-99bc-811330d8b8d1` |
| [`camera-lcd-preview`](projects/camera-lcd-preview) | Preview the camera module on the LCD | `8c69f33f-6bd7-4f51-84af-7baee22b5a0c` |
| [`camera-photo-app`](projects/camera-photo-app) | Capture, browse, and manage photos with the camera and touch LCD | `2d20ef98-8d52-4814-9294-d271628ca933` |
| [`usb-extend-screen`](projects/usb-extend-screen) | Use the LCD as an extended USB screen with touch and audio | `b3cb79a8-4bf2-487f-a60d-da797bfb47bd` |
| [`wifi-http-cam`](projects/wifi-http-cam) | Serve camera snapshots and an MJPEG stream over the camera hotspot | `34303918-8737-4e16-983d-d73e8ff3d73d` |
| [`sky-hop`](projects/sky-hop) | Official Raylib Lite Sky Hop game | `eb746ab3-3bd2-4a06-b6de-32d311d7c77d` |
| [`raylib-shooter`](projects/raylib-shooter) | Official Raylib Lite Shooter game | `c9aaeab5-4516-4625-b092-cbeed3607f7c` |
| [`tower-defense`](projects/tower-defense) | Official Raylib Lite Tower Defense game | `f519698c-e297-4344-bdc8-910be5f3d105` |
| [`last-zone-extraction`](projects/last-zone-extraction) | Official Raylib Lite Last Zone Extraction game | `f9713245-3c76-4749-9e94-86fb6423495` |
| [`living-worlds`](projects/living-worlds) | Official Raylib Lite Living Worlds game | `06e9e9ef-4f4f-4d89-a8ea-d81b663a43e2` |
| [`neon-rift-rally`](projects/neon-rift-rally) | Official Raylib Lite Neon Rift Rally game | `8dbd8470-aeb7-4407-9e05-c03c694d6129` |
| [`gmf-audio-player`](projects/gmf-audio-player) | Play Espressif’s sample MP3 through the audio codec | `86c8bd49-ab8c-438c-8d29-8169f2effd95` |
| [`ai-model-gallery`](projects/ai-model-gallery) | Switch between face detection, COCO detection, and camera preview | `64e530a9-d509-4c9e-aace-248d93c38754` |
| [`voice-wake-cmd`](projects/voice-wake-cmd) | Recognize wake words and spoken commands with spoken responses | `43438382-e3b8-4ed5-8c4e-25cc64224727` |
| [`voice-tts`](projects/voice-tts) | Synthesize Chinese speech through the audio codec | `5feee2ce-71f8-4abd-afb4-5dcb1dab059c` |

## Layout

```text
awesome-espressif-esp-mosaico/
├── common/
│   └── partitions/       # 16 MiB EspHub partition table matching esp32s31-16mb (8 MiB app slot)
├── projects/
│   ├── common/           # Shared raylib-esphub.patch for Raylib Lite registry examples
│   └── <slug>/
│       ├── project.json  # EspHub project UUID, name, description, boards, optional images
│       └── ...           # Local ESP-IDF project/, upstream.json + esphub.patch, or registry.json
├── scripts/
│   ├── build.py          # Build one or all projects and validate ESP32-S31 app.bin headers
│   ├── plan.mjs          # Incremental CI planner and shard splitter
│   ├── publish.mjs       # Sync metadata & publish releases via /v1/projects
│   └── validate.mjs      # Validate project manifests, upstream sources, and images
└── sdk.version           # Pinned esphub-ai/esphub-sdk git tag
```

## Build locally

Inside the pinned ESP-IDF `release-v6.2` container (`espressif/idf:release-v6.2@sha256:0e714292d8b4e6e75cb42e25461716221448858e125d96dbfea09732964c412d`):

```bash
python3 scripts/build.py --project hello-world --version 0.1.0 --out dist
python3 scripts/build.py --all --version 0.1.0 --out dist
```

`scripts/build.py` automatically checks out `esphub-ai/esphub-sdk` at the tag in `sdk.version` as `eh_agent`. Set `EH_SDK_DIR=/path/to/eh_agent` to build against a local checkout.

## Publishing to EspHub

Configure the repository secret `ESPHUB_API_KEY` (your Clerk personal API key `ak_...`) in GitHub Actions. On merges to `main`, `v*` tags, or manual workflow dispatch:

1. `npm run validate` and `npm test` check all manifests, build sources, and publishing logic.
2. Changed projects compile in the pinned `espressif/idf:release-v6.2` container with `sccache`, verifying ESP32-S31 headers (`chip_id = 32`), `app_elf_sha256`, `EH_SDK_VERSION`, and the 8 MiB `app` slot limit.
3. `scripts/publish.mjs sync` updates project metadata and any preview images via `PUT /v1/projects/:id`.
4. `scripts/publish.mjs release` uploads `app.bin` to presigned R2 staging via `POST /v1/uploads` and creates an immutable release via `POST /v1/projects/:id/releases`.

To onboard a new project locally without an `id`, create `projects/<slug>/project.json` and its build sources, then run:

```bash
ESPHUB_API_KEY=ak_... node scripts/publish.mjs register --project <slug>
```
