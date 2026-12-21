<script lang="ts">
    import { DFU, DFUse } from 'webdfu';
    import { onMount } from 'svelte';

    // --- Types ---
    type Hardware = 'earth' | 'estuary';
    type IOMap = Record<string, string>;
    type IO = {
        knobs?: IOMap; cv_in?: IOMap; gate_in?: IOMap;
        gate_out?: IOMap; cv_out?: IOMap;
        leds?: string; audio_in?: string; audio_out?: string;
    };
    type FirmwareAsset = { name: string; label: string; download_url: string; description: string; io: IO | null };
    type FlashStatus = 'idle' | 'connecting' | 'connected' | 'fetching' | 'erasing' | 'flashing' | 'done' | 'error';

    const IO_SECTIONS: { key: keyof IO; label: string; slots?: string[] }[] = [
        { key: 'knobs',     label: 'Knobs',     slots: ['1','2','3','4','5','6'] },
        { key: 'cv_in',     label: 'CV In',     slots: ['1','2'] },
        { key: 'gate_in',   label: 'Gate In',   slots: ['1','2'] },
        { key: 'gate_out',  label: 'Gate Out',  slots: ['1','2'] },
        { key: 'cv_out',    label: 'CV Out',    slots: ['1','2'] },
        { key: 'leds',      label: 'LEDs' },
        { key: 'audio_in',  label: 'Audio In' },
        { key: 'audio_out', label: 'Audio Out' },
    ];

    // --- Props ---
    let { initialHardware = 'earth' }: { initialHardware?: Hardware } = $props();

    // --- State ---
    let webUsbSupported = $state(true);
    let selectedHardware = $state<Hardware>(initialHardware);
    let firmwareByHardware = $state<Record<Hardware, FirmwareAsset[]>>({ earth: [], estuary: [] });
    let selectedFirmware = $state<FirmwareAsset | null>(null);
    let device: DFUse.Device | null = null;
    let status = $state<FlashStatus>('idle');
    let statusMessage = $state('');
    let progress = $state(0); // 0-100
    let loadingFirmware = $state(true);
    let firmwareError = $state('');

    const DAISY_VID = 0x0483;
    const DAISY_PID = 0xDF11;
    // Fallback only: the real chunk size comes from the device's DFU functional descriptor
    // (wTransferSize). Sending chunks larger than that can hang the transfer forever.
    const DEFAULT_TRANSFER_SIZE = 1024;
    let transferSize = DEFAULT_TRANSFER_SIZE;
    // Internal flash. The CCAM-Earth-CPP release firmwares are built with APP_TYPE = BOOT_NONE,
    // so they are flashed through the STM32 system bootloader (hold BOOT, tap RESET), not the
    // Daisy QSPI bootloader at 0x90040000. If that build type changes, change this too.
    const FLASH_START_ADDRESS = 0x08000000;

    // --- Derived ---
    let availableFirmware = $derived(firmwareByHardware[selectedHardware] ?? []);
    let canConnect = $derived(
        status === 'idle' && selectedFirmware !== null && webUsbSupported
    );
    let canFlash = $derived(status === 'connected' && selectedFirmware !== null);
    let isWorking = $derived(['connecting', 'fetching', 'erasing', 'flashing'].includes(status));

    // --- Lifecycle ---
    onMount(async () => {
        webUsbSupported = 'usb' in navigator;
        await loadFirmwareList();
    });

    // When hardware changes, reset firmware selection
    $effect(() => {
        selectedHardware;
        selectedFirmware = availableFirmware[0] ?? null;
    });

    // --- Functions ---
    async function loadFirmwareList() {
        loadingFirmware = true;
        firmwareError = '';
        try {
            const res = await fetch('/api/estuary/firmware.json');
            const data = await res.json();
            if (!res.ok) throw new Error(data.error ?? `Server error: ${res.status}`);
            firmwareByHardware = { earth: data.earth ?? [], estuary: data.estuary ?? [] };
        } catch (e: any) {
            firmwareError = e.message ?? 'Failed to load firmware list.';
        } finally {
            loadingFirmware = false;
        }
    }

    async function connectDevice() {
        status = 'connecting';
        statusMessage = 'Waiting for device selection…';
        let usbDevice: USBDevice | null = null;
        try {
            usbDevice = await navigator.usb.requestDevice({
                filters: [{ vendorId: DAISY_VID, productId: DAISY_PID }],
            });
            console.debug('[flasher] selected', usbDevice.productName, usbDevice.manufacturerName,
                'opened:', usbDevice.opened);

            const interfaces = DFU.findDeviceDfuInterfaces(usbDevice);
            if (interfaces.length === 0) {
                throw new Error('No DFU interfaces found. Make sure the device is in bootloader mode.');
            }

            // Some platforms (notably Windows) don't expose interface names via WebUSB.
            // DFUse needs those names to parse the memory map, so read them manually.
            await fixInterfaceNames(usbDevice, interfaces);

            console.debug('[flasher] DFU interfaces', interfaces.map((i: any) => i.name));

            // Pick the alt setting whose memory map covers the target address
            // (the bootloader exposes several, e.g. option bytes; interfaces[0] is not guaranteed).
            const target = interfaces.find((intf: any) => {
                try {
                    const map = DFUse.parseMemoryDescriptor(intf.name ?? '');
                    return map.segments.some((s: any) => s.start <= FLASH_START_ADDRESS && FLASH_START_ADDRESS < s.end);
                } catch {
                    return false;
                }
            });
            if (!target) {
                throw new Error('Could not find a DFU interface for internal flash. Put the device in bootloader mode: hold BOOT, tap RESET, then release BOOT.');
            }

            device = new DFUse.Device(usbDevice, target);
            await device.open();

            // Clear any leftover error state from a previous session and return to dfuIDLE.
            // (webdfu has no reset(); abortToIdle() is the equivalent.)
            await device.abortToIdle();

            transferSize = await readTransferSize(device);
            console.debug('[flasher] wTransferSize', transferSize);

            status = 'connected';
            statusMessage = 'Device connected. Ready to flash.';
        } catch (e: any) {
            console.error('[flasher] connect failed', e?.name, e);
            if (e?.name === 'NotFoundError') {
                status = 'idle';
                statusMessage = '';
            } else if (e?.name === 'SecurityError' || /access denied/i.test(e?.message ?? '')) {
                status = 'error';
                statusMessage =
                    'The browser could not open the device (Access denied). Close any other tab or program using it ' +
                    '(another flasher tab, STM32CubeProgrammer, dfu-util), then unplug and replug it. On Windows, the ' +
                    '"DFU in FS Mode" device must use the WinUSB driver: install it with Zadig, then try again.';
            } else {
                status = 'error';
                statusMessage = e?.message ?? String(e) ?? 'Failed to connect.';
            }
            await closeDevice();
            // A failure before DFUse.Device was created (e.g. in fixInterfaceNames) leaves the raw
            // handle open, which blocks later attempts from this or any other tab.
            if (usbDevice?.opened) {
                try { await usbDevice.close(); } catch {}
            }
        }
    }

    async function fixInterfaceNames(usbDevice: USBDevice, interfaces: any[]) {
        if (!interfaces.some((intf) => intf.name == null)) return;
        const temp = new DFU.Device(usbDevice, interfaces[0]);
        await usbDevice.open();
        if (usbDevice.configuration === null) {
            await usbDevice.selectConfiguration(1);
        }
        const mapping = await temp.readInterfaceNames();
        await temp.close();
        for (const intf of interfaces) {
            if (intf.name == null) {
                const conf = intf.configuration.configurationValue;
                const num = intf.interface.interfaceNumber;
                const alt = intf.alternate.alternateSetting;
                intf.name = mapping[conf]?.[num]?.[alt] ?? null;
            }
        }
    }

    async function readTransferSize(d: DFUse.Device): Promise<number> {
        try {
            const raw = await d.readConfigurationDescriptor(0);
            const config = DFU.parseConfigurationDescriptor(raw);
            const func = config.descriptors.find((desc: any) => desc.bDescriptorType === 0x21);
            const size = func?.wTransferSize;
            if (size && size > 0) return size;
        } catch (e) {
            console.warn('[flasher] could not read wTransferSize, using default', e);
        }
        return DEFAULT_TRANSFER_SIZE;
    }

    async function closeDevice() {
        const d = device;
        device = null;
        if (d) await d.close();
    }

    async function flashFirmware() {
        if (!device || !selectedFirmware) return;

        try {
            status = 'fetching';
            statusMessage = `Downloading ${selectedFirmware.label}…`;
            progress = 0;

            // Proxied through our server: GitHub release assets don't allow cross-origin fetches.
            const res = await fetch(`/api/estuary/firmware-bin?url=${encodeURIComponent(selectedFirmware.download_url)}`);
            if (!res.ok) throw new Error(`Failed to fetch firmware (${res.status}): ${await res.text()}`);
            const data = await res.arrayBuffer();

            device.startAddress = FLASH_START_ADDRESS;

            device.logProgress = (bytesSent: number, bytesTotal: number) => {
                if (bytesTotal > 0) {
                    progress = Math.round((bytesSent / bytesTotal) * 100);
                }
            };
            // After "Manifesting", the bootloader jumps to the new firmware and drops off USB, so
            // webdfu's last status request always fails. That is expected, not an error.
            let manifesting = false;
            device.logInfo = (msg: string) => {
                if (msg.startsWith('Copying data')) status = 'flashing';
                if (msg.startsWith('Manifesting')) manifesting = true;
                statusMessage = msg;
            };
            device.logWarning = (msg: string) => { statusMessage = msg; };
            device.logError = (msg: any) => {
                if (manifesting) {
                    console.debug('[flasher] device left DFU mode after manifestation (expected):', msg);
                    return;
                }
                statusMessage = String(msg);
            };

            status = 'erasing';
            statusMessage = 'Erasing flash memory…';

            console.debug('[flasher] writing', data.byteLength, 'bytes at 0x' + FLASH_START_ADDRESS.toString(16),
                'in', transferSize, 'byte chunks');
            await device.do_download(transferSize, data, true);

            status = 'done';
            statusMessage = 'Firmware flashed successfully! Unplug and replug your device.';
            progress = 100;
        } catch (e: any) {
            status = 'error';
            statusMessage = e?.message ?? String(e) ?? 'Flash failed.';
            await closeDevice();
        }
    }

    async function reset() {
        status = 'idle';
        statusMessage = '';
        progress = 0;
        await closeDevice();
    }
</script>

<div class="font-mono text-sm flex flex-col gap-6">

    {#if !webUsbSupported}
        <div class="border border-dashed border-[var(--color-Orange)] p-4 text-[var(--color-Orange)]">
            WebUSB is not supported in this browser. Please use Chrome or Edge to flash firmware.
        </div>
    {/if}

    <!-- Hardware selector -->
    <div>
        <p class="text-xs uppercase tracking-widest text-textColor/50 mb-3">Hardware</p>
        <div class="flex gap-0 border border-dashed border-borderColor/30">
            {#each (['earth', 'estuary'] as Hardware[]) as hw}
                <button
                    type="button"
                    onclick={() => { selectedHardware = hw; status = 'idle'; closeDevice(); }}
                    disabled={isWorking}
                    class="flex-1 py-2 px-4 text-center transition-colors
                        {selectedHardware === hw
                            ? 'bg-textColor text-backgroundColor'
                            : 'hover:bg-textColor/10'}"
                >
                    {hw}
                </button>
            {/each}
        </div>
    </div>

    <!-- Firmware selector -->
    <div>
        <p class="text-xs uppercase tracking-widest text-textColor/50 mb-3">Firmware</p>
        {#if loadingFirmware}
            <p class="text-textColor/50">Loading firmware list…</p>
        {:else if firmwareError}
            <div class="border border-dashed border-[var(--color-Orange)] p-3 text-[var(--color-Orange)]">
                {firmwareError}
                <button onclick={loadFirmwareList} class="underline ml-2">Retry</button>
            </div>
        {:else if availableFirmware.length === 0}
            <p class="text-textColor/50">No firmware available yet for {selectedHardware}.</p>
        {:else}
            <div class="flex flex-col border border-dashed border-borderColor/30">
                {#each availableFirmware as fw}
                    <button
                        type="button"
                        onclick={() => { selectedFirmware = fw; }}
                        disabled={isWorking}
                        class="py-2 px-4 text-left transition-colors border-b border-dashed border-borderColor/30 last:border-b-0
                            {selectedFirmware?.name === fw.name
                                ? 'bg-textColor text-backgroundColor'
                                : 'hover:bg-textColor/10'}"
                    >
                        {fw.label}
                    </button>
                {/each}
            </div>
        {/if}
    </div>

    <!-- IO metadata -->
    {#if selectedFirmware?.io}
        {@const io = selectedFirmware.io}
        <div class="border border-dashed border-borderColor/30">
            {#if selectedFirmware.description}
                <p class="px-4 py-3 text-textColor/70 border-b border-dashed border-borderColor/30">
                    {selectedFirmware.description}
                </p>
            {/if}
            <div class="divide-y divide-dashed divide-borderColor/30">
                {#each IO_SECTIONS as section}
                    {@const val = io[section.key]}
                    {#if val !== undefined}
                        <div class="px-4 py-2 grid grid-cols-[6rem_1fr] gap-4 items-start">
                            <span class="text-xs uppercase tracking-widest text-textColor/40 pt-0.5">{section.label}</span>
                            {#if section.slots}
                                <div class="flex flex-col gap-1">
                                    {#each section.slots as slot}
                                        {@const desc = (val as Record<string,string>)[slot]}
                                        {#if desc}
                                            <div class="grid grid-cols-[1.25rem_1fr] gap-2 {desc === 'unused' ? 'text-textColor/25' : ''}">
                                                <span>{slot}</span>
                                                <span>{desc}</span>
                                            </div>
                                        {/if}
                                    {/each}
                                </div>
                            {:else}
                                <span class="{val === 'unused' ? 'text-textColor/25' : ''}">{val}</span>
                            {/if}
                        </div>
                    {/if}
                {/each}
            </div>
        </div>
    {/if}

    <!-- Actions -->
    {#if status === 'idle' || status === 'error'}
        <button
            type="button"
            onclick={connectDevice}
            disabled={!canConnect}
            class="border border-dashed border-borderColor px-4 py-2 transition-colors
                enabled:hover:bg-textColor enabled:hover:text-backgroundColor
                disabled:opacity-30 disabled:cursor-not-allowed"
        >
            Connect device
        </button>
    {:else if status === 'connected'}
        <button
            type="button"
            onclick={flashFirmware}
            disabled={!canFlash}
            class="bg-textColor text-backgroundColor px-4 py-2 transition-opacity
                enabled:hover:opacity-80 disabled:opacity-30 disabled:cursor-not-allowed"
        >
            Flash "{selectedFirmware?.label}"
        </button>
    {:else if status === 'done'}
        <button
            type="button"
            onclick={reset}
            class="border border-dashed border-borderColor px-4 py-2 hover:bg-textColor hover:text-backgroundColor transition-colors"
        >
            Flash another
        </button>
    {/if}

    <!-- Progress + status -->
    {#if isWorking || status === 'done' || status === 'error'}
        <div class="flex flex-col gap-2">
            {#if isWorking || status === 'done'}
                <div class="w-full border border-dashed border-borderColor/30 h-2">
                    <div
                        class="h-full bg-textColor transition-all"
                        style="width: {progress}%"
                    ></div>
                </div>
            {/if}
            <p class="{status === 'error' ? 'text-[var(--color-Orange)]' : 'text-textColor/70'}">
                {statusMessage}
            </p>
        </div>
    {/if}

</div>
