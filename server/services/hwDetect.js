/**
 * Hardware Detection Service
 * 
 * Detects available hardware acceleration capabilities:
 * - NVIDIA GPU (NVENC/NVDEC via nvidia-smi)
 * - VAAPI (Linux integrated GPU acceleration)
 * - QuickSync (Intel GPU acceleration)
 * 
 * Results are cached at startup and exposed via API.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');

// Cache detection results
let hwCapabilities = null;
let pendingDetection = null;

function queryDevice(binary, args, timeout = 5000) {
    return new Promise((resolve, reject) => {
        execFile(binary, args, { timeout, encoding: 'utf8', windowsHide: true },
            (err, stdout) => err ? reject(err) : resolve(stdout));
    });
}

/**
 * NVIDIA GPU compute capability requirements for codec support
 * Source: https://developer.nvidia.com/video-encode-and-decode-gpu-support-matrix-new
 */
const NVDEC_MIN_COMPUTE = {
    h264: 3.0,   // Kepler+
    hevc: 5.0,   // Maxwell GM206+
    av1: 8.0,    // Ada Lovelace+
};

/**
 * Detect NVIDIA GPU and its capabilities
 */
async function detectNvidia() {
    try {
        // Query GPU info via nvidia-smi
        const result = await queryDevice('nvidia-smi', ['--query-gpu=name,compute_cap', '--format=csv,noheader']);

        const lines = result.trim().split('\n');
        if (lines.length === 0 || !lines[0]) {
            return { available: false };
        }

        // Parse "NVIDIA GeForce RTX 3080, 8.6"
        const parts = lines[0].split(',');
        if (parts.length < 2) {
            return { available: false };
        }

        const gpuName = parts[0].trim();
        const computeCap = parseFloat(parts[1].trim());

        // Determine supported codecs based on compute capability
        const supportedCodecs = [];
        for (const [codec, minCap] of Object.entries(NVDEC_MIN_COMPUTE)) {
            if (computeCap >= minCap) {
                supportedCodecs.push(codec);
            }
        }

        console.log(`[HwDetect] NVIDIA GPU detected: ${gpuName} (compute ${computeCap})`);
        console.log(`[HwDetect] NVDEC supported codecs: ${supportedCodecs.join(', ')}`);

        return {
            available: true,
            name: gpuName,
            computeCap,
            supportedCodecs,
            encoder: 'h264_nvenc',
            decoder: 'h264_cuvid'
        };
    } catch (err) {
        // nvidia-smi not found or no GPU
        console.log('[HwDetect] No NVIDIA GPU detected');
        return { available: false };
    }
}

/**
 * Detect VAAPI support (Linux only)
 * Checks for /dev/dri/renderD* devices
 */
async function detectVAAPI() {
    if (os.platform() !== 'linux') {
        return { available: false, reason: 'VAAPI is Linux-only' };
    }

    try {
        // Check for render nodes
        const devices = fs.readdirSync('/dev/dri').filter(name => /^renderD\d+$/.test(name)).sort();
        if (devices.length === 0) {
            return { available: false, reason: 'No render devices found' };
        }

        // Use first available device
        const device = '/dev/dri/' + devices[0];
        console.log(`[HwDetect] VAAPI device found: ${device}`);

        return {
            available: true,
            device,
            encoder: 'h264_vaapi',
            decoder: 'vaapi'
        };
    } catch (err) {
        console.log('[HwDetect] VAAPI not available');
        return { available: false };
    }
}

/**
 * Detect Intel QuickSync support
 * Checks if FFmpeg can use QSV
 */
async function detectQuickSync(ffmpegPath = 'ffmpeg') {
    try {
        if (os.platform() === 'win32') {
            const result = await queryDevice('wmic', ['path', 'win32_VideoController', 'get', 'name']);
            return result.toLowerCase().includes('intel')
                ? { available: true, encoder: 'h264_qsv', decoder: 'h264_qsv' }
                : { available: false, reason: 'No Intel GPU found' };
        }
        if (os.platform() !== 'linux') return { available: false, reason: 'Unsupported QSV platform' };

        const nodes = fs.readdirSync('/dev/dri').filter(name => /^renderD\d+$/.test(name));
        const intel = [], unknown = [];
        for (const name of nodes) {
            const device = '/dev/dri/' + name;
            try { fs.accessSync(device, fs.constants.R_OK | fs.constants.W_OK); } catch { continue; }
            try {
                const vendor = fs.readFileSync('/sys/class/drm/' + name + '/device/vendor', 'utf8').trim().toLowerCase();
                if (vendor === '0x8086') intel.push(device);
            } catch { unknown.push(device); }
        }
        // Some containers hide sysfs. Only use the PCI fallback for a single unclassified mapped device.
        if (!intel.length && nodes.length === 1 && unknown.length === 1) {
            try {
                const pci = await queryDevice('lspci', [], 2000);
                if (pci.split('\n').some(line => /VGA|display|3D/i.test(line) && /intel/i.test(line))) intel.push(unknown[0]);
            } catch { /* No PCI utility or Intel adapter visible. */ }
        }
        for (const device of intel) {
            const usable = await new Promise(resolve => {
                execFile(ffmpegPath, ['-hide_banner', '-loglevel', 'error',
                    '-init_hw_device', 'qsv=probe:hw,child_device=' + device + ',child_device_type=vaapi',
                    '-filter_hw_device', 'probe', '-f', 'lavfi', '-i', 'color=s=64x64:r=1',
                    '-vf', 'format=nv12,hwupload=extra_hw_frames=16', '-c:v', 'h264_qsv',
                    '-frames:v', '1', '-f', 'null', '-'],
                { timeout: 5000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 256 * 1024 }, error => resolve(!error));
            });
            if (usable) {
                console.log('[HwDetect] QuickSync encode verified on ' + device);
                return { available: true, device, encoder: 'h264_qsv', decoder: 'h264_qsv' };
            }
        }
        return { available: false, reason: intel.length ? 'QSV encode test failed' : 'No accessible Intel render device found' };
    } catch {
        return { available: false, reason: 'QuickSync not available' };
    }
}

/**
 * Detect AMD AMF support (Windows only)
 * Linux AMD uses VAAPI (detected separately)
 */
async function detectAMF() {
    if (os.platform() !== 'win32') {
        // On Linux, AMD GPUs use VAAPI which is detected separately
        return { available: false, reason: 'AMF is Windows-only (Linux uses VAAPI)' };
    }

    try {
        // Windows: Check via WMIC for AMD/Radeon
        const result = await queryDevice('wmic', ['path', 'win32_VideoController', 'get', 'name']);

        const lowerResult = result.toLowerCase();
        const hasAmdGpu = lowerResult.includes('amd') || lowerResult.includes('radeon');

        if (!hasAmdGpu) {
            return { available: false, reason: 'No AMD GPU found' };
        }

        // Extract GPU name for display
        const lines = result.trim().split('\n').filter(l => l.trim());
        let gpuName = 'AMD GPU';
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.toLowerCase().includes('amd') || trimmed.toLowerCase().includes('radeon')) {
                gpuName = trimmed;
                break;
            }
        }

        console.log(`[HwDetect] AMD GPU detected: ${gpuName}`);

        return {
            available: true,
            name: gpuName,
            encoder: 'h264_amf',
            decoder: 'h264'  // AMF has limited decode support, often uses software
        };
    } catch (err) {
        console.log('[HwDetect] AMF not available');
        return { available: false };
    }
}

/**
 * Detect all hardware capabilities
 * Results are cached for performance
 */
async function detect(ffmpegPath) {
    if (hwCapabilities !== null) {
        return hwCapabilities;
    }
    pendingDetection ||= probeHardware(ffmpegPath).finally(() => { pendingDetection = null; });
    return pendingDetection;
}

async function probeHardware(ffmpegPath) {
    console.log('[HwDetect] Probing hardware acceleration capabilities...');

    const [nvidia, vaapi, qsv, amf] = await Promise.all([
        detectNvidia(),
        detectVAAPI(),
        detectQuickSync(ffmpegPath),
        detectAMF()
    ]);

    // Determine recommended encoder (priority: NVENC > AMF > QSV > VAAPI > Software)
    let recommended = 'software';
    if (nvidia.available) {
        recommended = 'nvenc';
    } else if (amf.available) {
        recommended = 'amf';
    } else if (qsv.available) {
        recommended = 'qsv';
    } else if (vaapi.available) {
        recommended = 'vaapi';
    }

    hwCapabilities = {
        nvidia,
        amf,
        vaapi,
        qsv,
        recommended,
        platform: os.platform(),
        detectedAt: new Date().toISOString()
    };

    console.log(`[HwDetect] Recommended encoder: ${recommended}`);

    return hwCapabilities;
}

/**
 * Get cached capabilities (or detect if not cached)
 */
function getCapabilities() {
    return hwCapabilities;
}

/**
 * Force re-detection (clears cache)
 */
async function refresh(ffmpegPath) {
    hwCapabilities = null;
    return detect(ffmpegPath);
}

module.exports = {
    detect,
    getCapabilities,
    refresh,
    detectNvidia,
    detectAMF,
    detectVAAPI,
    detectQuickSync
};
