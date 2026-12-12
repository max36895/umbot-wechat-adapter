import { createHash } from 'crypto';
import { AppContext } from 'umbot';
import type { IIngressRequest } from 'umbot';
import { WeChatAdapter } from '../src';

const TOKEN = 'ingress_token';

const sign = (timestamp: string, nonce: string, token = TOKEN): string =>
    createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest('hex');

const query = (timestamp = String(Math.floor(Date.now() / 1000)), nonce = 'n'): string =>
    new URLSearchParams({
        signature: sign(timestamp, nonce),
        timestamp,
        nonce,
    }).toString();

const request = (
    method: string,
    url: string,
    body = '',
    headers: Record<string, string> = {},
): IIngressRequest => ({
    method,
    url,
    headers,
    rawBody: body,
    rawBodyBuffer: Buffer.from(body),
});

const xml = (content: string, extra = ''): string =>
    `<xml><ToUserName><![CDATA[gh_acc]]></ToUserName><FromUserName><![CDATA[open_1]]></FromUserName>` +
    `<CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType>` +
    `<Content><![CDATA[${content}]]></Content><MsgId>7</MsgId>${extra}</xml>`;

describe('WeChatIngress', () => {
    let adapter: WeChatAdapter;

    beforeEach(() => {
        const context = new AppContext();
        context.setLogger({ log: (): void => {}, error: (): void => {}, warn: (): void => {} });
        adapter = new WeChatAdapter(TOKEN);
        adapter.init(context);
    });

    it('GET-верификация отвечает echostr при верной подписи', () => {
        const url = `/?${query()}&echostr=echo-123`;
        expect(adapter.handleIngress(request('GET', url))).toEqual({
            ack: { statusCode: 200, body: 'echo-123' },
        });
    });

    it('GET-верификация отклоняет неверную подпись', () => {
        const url = `/?signature=bad&timestamp=1&nonce=n&echostr=echo-123`;
        expect(adapter.handleIngress(request('GET', url))).toEqual({
            ack: { statusCode: 401, body: '' },
        });
    });

    it('GET без echostr — чужой маршрут', () => {
        expect(adapter.handleIngress(request('GET', `/?${query()}`))).toBeNull();
    });

    it('разбирает XML при верной подписи из query', () => {
        const body = xml('Привет');
        const result = adapter.handleIngress(
            request('POST', `/?${query()}`, body, {
                'content-type': 'text/xml; charset=utf-8',
            }),
        );
        expect(result).toEqual({
            query: expect.objectContaining({
                FromUserName: 'open_1',
                MsgType: 'text',
                Content: 'Привет',
            }),
        });
    });

    it('принимает параметры подписи, продублированные в заголовки', () => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const nonce = 'n';
        const body = xml('Привет');
        const result = adapter.handleIngress(
            request('POST', '/wechat', body, {
                'content-type': 'application/xml',
                'x-wechat-signature': sign(timestamp, nonce),
                'x-wechat-timestamp': timestamp,
                'x-wechat-nonce': nonce,
            }),
        );
        expect(result).toEqual({ query: expect.objectContaining({ Content: 'Привет' }) });
    });

    it('отклоняет неверную и отсутствующую подпись, не проваливаясь в JSON-путь', () => {
        const body = xml('Привет');
        expect(adapter.handleIngress(request('POST', '/wechat', body))).toEqual({
            ack: { statusCode: 401, body: '' },
        });
        expect(
            adapter.handleIngress(request('POST', '/?signature=bad&timestamp=1&nonce=n', body)),
        ).toEqual({ ack: { statusCode: 401, body: '' } });
    });

    it('просроченный timestamp отклоняется (подпись не покрывает тело)', () => {
        const old = String(Math.floor(Date.now() / 1000) - 3600);
        expect(adapter.handleIngress(request('POST', `/?${query(old)}`, xml('Привет')))).toEqual({
            ack: { statusCode: 401, body: '' },
        });
    });

    it('распознанный XML с битым телом получает 400', () => {
        expect(
            adapter.handleIngress(
                request('POST', `/?${query()}`, '<xml><ToUserName>a</ToUserName>'),
            ),
        ).toEqual({ ack: { statusCode: 400, body: '' } });
    });

    it('JSON и чужой XML не перехватываются', () => {
        expect(
            adapter.handleIngress(
                request('POST', '/wechat', '{"update_id":1}', {
                    'content-type': 'application/json',
                }),
            ),
        ).toBeNull();
        expect(
            adapter.handleIngress(
                request('POST', '/wechat', '<xml><Order>42</Order></xml>', {
                    'content-type': 'text/xml',
                }),
            ),
        ).toBeNull();
    });

    it('без токена проверка подписи выключена (opt-in), как в ядре', () => {
        const context = new AppContext();
        context.setLogger({ log: (): void => {}, error: (): void => {}, warn: (): void => {} });
        const noToken = new WeChatAdapter();
        noToken.init(context);
        expect(noToken.handleIngress(request('GET', '/?echostr=echo'))).toEqual({
            ack: { statusCode: 200, body: 'echo' },
        });
        expect(noToken.handleIngress(request('POST', '/wechat', xml('Привет')))).toEqual({
            query: expect.objectContaining({ Content: 'Привет' }),
        });
    });
});
