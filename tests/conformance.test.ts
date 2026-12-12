import { createHash } from 'crypto';

const sendTextMessage = jest.fn().mockResolvedValue({ errcode: 0, errmsg: 'ok' });

jest.mock('../src/API/WeChatRequest', () => ({
    WeChatRequest: jest.fn().mockImplementation(() => ({
        sendTextMessage,
        sendImage: jest.fn().mockResolvedValue({ errcode: 0, errmsg: 'ok' }),
        sendVoice: jest.fn().mockResolvedValue({ errcode: 0, errmsg: 'ok' }),
        getUserInfo: jest.fn().mockResolvedValue(null),
        uploadImage: jest.fn().mockResolvedValue(null),
        uploadVoice: jest.fn().mockResolvedValue(null),
        downloadMedia: jest.fn().mockResolvedValue(null),
    })),
    getErrorMsg: jest.fn(),
    getErrorToken: jest.fn(),
}));

import { runAdapterConformance } from 'umbot/test';
import type { IConformanceRequest } from 'umbot/test';
import { WeChatAdapter } from '../src';

const TOKEN = 'conformance_token';

const sign = (timestamp: string, nonce: string): string =>
    createHash('sha1').update([TOKEN, timestamp, nonce].sort().join('')).digest('hex');

const url = (timestamp = String(Math.floor(Date.now() / 1000)), nonce = 'n'): string =>
    `/wechat?${new URLSearchParams({
        signature: sign(timestamp, nonce),
        timestamp,
        nonce,
    }).toString()}`;

const xml = (content: string): string =>
    `<xml><ToUserName><![CDATA[gh_acc]]></ToUserName><FromUserName><![CDATA[open_1]]></FromUserName>` +
    `<CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType>` +
    `<Content><![CDATA[${content}]]></Content><MsgId>7</MsgId></xml>`;

const serviceXml = (): string =>
    `<xml><ToUserName><![CDATA[gh_acc]]></ToUserName><FromUserName><![CDATA[open_1]]></FromUserName>` +
    `<CreateTime>1700000000</CreateTime><MsgType><![CDATA[event]]></MsgType>` +
    `<Event><![CDATA[TEMPLATESENDJOBFINISH]]></Event>` +
    `<Status><![CDATA[failed:user block]]></Status></xml>`;

const fixture = (body: string, headers: Record<string, string> = {}): IConformanceRequest => ({
    body,
    url: url(),
    headers: { 'content-type': 'text/xml; charset=utf-8', ...headers },
});

describe('WeChat conformance kit', () => {
    it('проходит проверку контракта платформенного адаптера umbot 3.2', async () => {
        const report = await runAdapterConformance({
            adapter: new WeChatAdapter(TOKEN),
            createAdapter: () => new WeChatAdapter(TOKEN),
            fixtures: {
                text: fixture(xml('привет')),
                badSignature: {
                    ...fixture(xml('привет')),
                    url: '/wechat?signature=bad&timestamp=1&nonce=n',
                },
                missingSignature: { ...fixture(xml('привет')), url: '/wechat' },
                serviceEvent: fixture(serviceXml()),
            },
        });

        expect(report.failed).toEqual([]);
        expect(report.passed).toEqual(
            expect.arrayContaining([
                'platform-detection',
                'signature',
                'private-text',
                'service-events',
                'duplicate-delivery',
                'ack-queue-modes',
                'unsupported-ui',
            ]),
        );
        // У Official Account нет групповых чатов и batch-конвертов.
        expect(report.skipped.map((item) => item.scenario)).toEqual(
            expect.arrayContaining(['group-chat', 'batch']),
        );
        expect(report.capabilities).toMatchObject({
            platformName: 'wechat',
            isVoice: false,
            hasHandleIngress: true,
            signatureSupported: true,
            signatureCheckEnabled: true,
            ackDeadline: 5000,
        });
    });
});
