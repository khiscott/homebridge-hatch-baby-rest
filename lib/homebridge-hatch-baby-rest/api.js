import { apiPath, requestWithRetry, RestClient, } from "./rest-client.js";
import { Product, } from "../shared/hatch-sleep-types.js";
import { thingShadow as AwsIotDevice } from 'aws-iot-device-sdk';
import { delay, logDebug, logError, logInfo } from "../shared/util.js";
import { RestPlus } from "./rest-plus.js";
import { RestIot } from "./rest-iot.js";
import { RestMini } from "./rest-mini.js";
import { Restore } from "./restore.js";
import { BehaviorSubject } from 'rxjs';
import { IotDevice } from "./iot-device.js";
const knownProducts = [
    Product.restPlus,
    Product.riot,
    Product.riotPlus,
    Product.restMini,
    Product.restore,
    Product.restoreIot,
    Product.restoreV4,
    Product.restoreV5,
    Product.restBaby,
], ignoredProducts = [
    // Known, but not supported
    Product.rest,
    Product.alexa,
    Product.grow,
    Product.answeredReader,
], iotClientRefreshPeriod = 50 * 60 * 1000; // refresh client every 50 minutes (AWS Cognito credentials expire after ~1 hour)
export class HatchBabyApi {
    config;
    restClient;
    constructor(config) {
        this.config = config;
        this.restClient = new RestClient(this.config);
    }
    getAccount() {
        return this.restClient.getAccount();
    }
    getMember() {
        return this.restClient.request({
            url: apiPath('service/app/v2/member'),
        });
    }
    async getIotDevices(...products) {
        // Combine the user's products with the known products to ensure we get all devices
        const productFetchQueryString = products
            .map((product) => 'iotProducts=' + product)
            .join('&'), devices = (await this.restClient.request({
            url: apiPath('service/app/iotDevice/v2/fetch?' + productFetchQueryString),
        })) || [];
        return devices;
    }
    async createAwsIotClient() {
        const iotResponse = await this.restClient.request({
            url: apiPath('service/app/restPlus/token/v1/fetch'),
        }), { Credentials: credentials } = await requestWithRetry({
            url: `https://cognito-identity.${iotResponse.region}.amazonaws.com`,
            method: 'POST',
            headers: {
                'content-type': 'application/x-amz-json-1.1',
                'X-Amz-Target': 'AWSCognitoIdentityService.GetCredentialsForIdentity',
            },
            json: {
                IdentityId: iotResponse.identityId,
                Logins: {
                    'cognito-identity.amazonaws.com': iotResponse.token,
                },
            },
        }), mqttClient = new AwsIotDevice({
            protocol: 'wss',
            host: iotResponse.endpoint.replace('https://', ''),
            accessKeyId: credentials.AccessKeyId,
            secretKey: credentials.SecretKey,
            sessionToken: credentials.SessionToken,
        });
        return mqttClient;
    }
    async getOnIotClient() {
        /* eslint-disable prefer-const */
        let onIotClient, refreshTimeout, offlineTimeout, replacingClient = false, replaceIotClient;
        /* eslint-enable prefer-const */
        const scheduleRefresh = () => {
            clearTimeout(refreshTimeout);
            refreshTimeout = setTimeout(() => {
                replaceIotClient('scheduled credential refresh').catch(logError);
            }, iotClientRefreshPeriod);
            refreshTimeout.unref?.();
        }, createNewIotClient = async () => {
            try {
                const previousMqttClient = onIotClient?.getValue();
                if (previousMqttClient) {
                    try {
                        previousMqttClient.end();
                    }
                    catch (e) {
                        logError('Failed to end previous MQTT Client');
                        logError(e);
                    }
                }
                logDebug('Creating new MQTT Client');
                const mqttClient = await this.createAwsIotClient();
                mqttClient.on('error', (error) => {
                    if (error.message.includes('(403)')) {
                        logError('MQTT Client No Longer Authorized');
                    }
                    else {
                        logError('MQTT Error:');
                        logError(error);
                    }
                    replaceIotClient('MQTT error').catch(logError);
                });
                // If the connection drops and does not recover on its own within
                // 2 minutes, assume the client is dead (e.g. expired credentials
                // that fail reconnection without emitting an error) and replace it.
                mqttClient.on('offline', () => {
                    logDebug('MQTT client offline');
                    clearTimeout(offlineTimeout);
                    offlineTimeout = setTimeout(() => {
                        replaceIotClient('MQTT client offline for 2 minutes').catch(logError);
                    }, 2 * 60 * 1000);
                    offlineTimeout.unref?.();
                });
                mqttClient.on('connect', () => {
                    clearTimeout(offlineTimeout);
                });
                logDebug('Created new MQTT Client');
                return mqttClient;
            }
            catch (e) {
                logError('Failed to Create an MQTT Client');
                logError(e);
                throw e;
            }
        };
        replaceIotClient = async (reason) => {
            if (replacingClient) {
                return;
            }
            replacingClient = true;
            clearTimeout(offlineTimeout);
            logDebug(`Replacing MQTT client (${reason})`);
            try {
                // Retry indefinitely with capped backoff. A single failed attempt
                // (network blip, Hatch API outage) must never permanently kill the
                // connection - that previously required a homebridge restart.
                for (let attempt = 1;; attempt++) {
                    try {
                        const client = await createNewIotClient();
                        onIotClient?.next(client);
                        scheduleRefresh();
                        return;
                    }
                    catch (_) {
                        const backoffMs = Math.min(attempt * 30 * 1000, 5 * 60 * 1000);
                        logError(`Failed to replace MQTT client (attempt ${attempt}). Retrying in ${backoffMs / 1000} seconds`);
                        await delay(backoffMs);
                    }
                }
            }
            finally {
                replacingClient = false;
            }
        };
        onIotClient = new BehaviorSubject(await createNewIotClient());
        scheduleRefresh();
        return onIotClient;
    }
    async getDevices() {
        const [devices, member, onIotClient] = await Promise.all([
            this.getIotDevices(...knownProducts),
            this.getMember(),
            this.getOnIotClient(),
        ]), createDevices = (product, Device) => {
            return devices
                .filter((device) => device.product === product)
                .map((info) => new Device(info, onIotClient, this.restClient));
        };
        for (const product of member.products) {
            if (!knownProducts.includes(product) &&
                !ignoredProducts.includes(product)) {
                const debugMessage = this.config.debug
                    ? ''
                    : '. Set `"debug": true` in your config to see more device details.';
                logInfo('Unsupported Product Found: ' + product + debugMessage);
                if (this.config.debug) {
                    this.getIotDevices(product)
                        .then(async (unknownDevices) => {
                        const debugDevices = unknownDevices.map((device) => new IotDevice(device, onIotClient));
                        for (const device of debugDevices) {
                            try {
                                logInfo(`Debug info for ${product} ${device.info.name}:`);
                                logInfo(JSON.stringify({
                                    ...device.info,
                                    id: '***',
                                    macAddress: '***',
                                    thingName: '***',
                                    memberId: '***',
                                    email: '***',
                                }, null, 2));
                                logInfo(`State for ${product} ${device.info.name}:`);
                                logInfo(JSON.stringify(await device.getCurrentState(), null, 2));
                            }
                            catch (e) {
                                logError(`Failed to get debug info for ${product} ${device.info.name}`);
                                logError(e);
                            }
                        }
                    })
                        .catch((error) => {
                        logError('Failed to get debug info for ' + product);
                        logError(error);
                    });
                }
            }
        }
        return {
            restPluses: createDevices(Product.restPlus, RestPlus),
            restIots: createDevices(Product.riot, RestIot),
            restIotPluses: createDevices(Product.riotPlus, RestIot),
            restMinis: createDevices(Product.restMini, RestMini),
            restores: createDevices(Product.restore, Restore),
            restoreIots: createDevices(Product.restoreIot, RestIot),
            restoreV4s: createDevices(Product.restoreV4, RestIot),
            restoreV5s: createDevices(Product.restoreV5, RestIot),
            restBabies: createDevices(Product.restBaby, RestIot),
        };
    }
}
