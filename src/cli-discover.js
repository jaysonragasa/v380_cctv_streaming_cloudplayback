'use strict';

const { discoverV380Cameras } = require('./v380/discovery');

async function main() {
  console.log('Scanning LAN for V380 cameras (UDP 10008/10009)...');
  const devices = await discoverV380Cameras({ timeoutMs: 2500, retries: 4 });
  if (devices.length === 0) {
    console.log('No V380 cameras replied on the local network.');
    console.log('Tip: Make sure your PC and camera are on the same Wi-Fi/LAN, or use Cloud mode with the Device ID.');
    return;
  }
  console.log(`Found ${devices.length} camera(s):`);
  for (const d of devices) {
    console.log(`  - Device ID: ${d.deviceId}  IP: ${d.ip}  MAC: ${d.mac}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
