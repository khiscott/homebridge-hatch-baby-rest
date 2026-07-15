import { setHap } from "../shared/hap.js";
import { HatchBabyRestPlatform, platformName, pluginName } from "./platform.js";
import { migrateRestBluetooth } from "../shared/migrate-bluetooth.js";
export default function (homebridge) {
    setHap(homebridge.hap);
    migrateRestBluetooth(homebridge);
    homebridge.registerPlatform(pluginName, platformName, HatchBabyRestPlatform, true);
}
