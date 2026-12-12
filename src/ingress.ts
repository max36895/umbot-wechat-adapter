/**
 * HTTP ingress WeChat: проверка подписи по query-параметрам, GET-верификация
 * URL и разбор XML прямо в `bot.start()` — без отдельного транспортного слоя.
 */
import type { IIngressRequest, IIngressResult } from 'umbot';
import type { IWeChatRequestContent } from './IWeChatPlatform';
import { parseWeChatXml, verifyWeChatSignature } from './webhook';

/** Параметры подписи WeChat из строки запроса (или продублированные в заголовки). */
interface IWeChatSignatureParams {
    signature?: string | undefined;
    timestamp?: string | undefined;
    nonce?: string | undefined;
    echostr?: string | undefined;
}

/**
 * Конфигурация ingress. Токен и максимальный возраст подписи читаются лениво:
 * `setAppConfig()` и `init()` могут выполниться после создания адаптера.
 */
export interface IWeChatIngressConfig {
    /** Token из кабинета Official Account; пустой — проверка подписи выключена (opt-in). */
    token: () => string | undefined;
    /** Допустимое расхождение timestamp, сек; `0` — не проверять. */
    signatureMaxAge: () => number;
}

const SIGNATURE_HEADER = 'x-wechat-signature';
const TIMESTAMP_HEADER = 'x-wechat-timestamp';
const NONCE_HEADER = 'x-wechat-nonce';

/**
 * Разбирает параметры из URL. Ошибка разбора не бросается: чужой/битый URL —
 * это «не WeChat», а не повод уронить обработчик запроса.
 * @param url URL запроса как пришёл (может быть относительным)
 * @returns Параметры подписи и `echostr`
 */
function readParams(url: string): IWeChatSignatureParams {
    try {
        const search = new URL(url, 'http://localhost').searchParams;
        const value = (name: string): string | undefined => search.get(name) ?? undefined;
        return {
            signature: value('signature'),
            timestamp: value('timestamp'),
            nonce: value('nonce'),
            echostr: value('echostr'),
        };
    } catch {
        return {};
    }
}

/**
 * HTTP ingress для WeChat Official Account.
 *
 * - GET с `echostr` — проверка адреса из кабинета: ответ ровно `echostr`;
 * - POST с XML-телом — подпись из query-параметров (`signature`, `timestamp`,
 *   `nonce`), разбор XML и передача объекта в обычный pipeline;
 * - POST с разобранным объектом (serverless передаёт `parseWeChatXml()` как
 *   JSON) — тот же конверт WeChat, подпись берётся из заголовков `x-wechat-*`;
 * - всё остальное — `null`, запрос обработают другие адаптеры или JSON-путь.
 *
 * Распознанный запрос с неверной подписью получает 401 и не проваливается в
 * JSON-путь: иначе чужой протокол обошёл бы проверку.
 */
export class WeChatIngress {
    readonly #config: IWeChatIngressConfig;

    /**
     * @param config Ленивые источники токена и предела свежести подписи
     */
    constructor(config: IWeChatIngressConfig) {
        this.#config = config;
    }

    /**
     * Обрабатывает запрос или отказывается от него.
     * @param request Сырой запрос: метод, URL, заголовки, исходные байты и UTF-8 тело
     * @returns Разобранный payload, немедленный ответ либо `null` для чужого маршрута
     */
    handle(request: IIngressRequest): IIngressResult | null {
        const method = request.method.toUpperCase();
        const params = readParams(request.url);
        if (method === 'GET') {
            return this.#handleVerification(params);
        }
        if (method !== 'POST' || !this.#recognizes(request, params)) {
            return null;
        }
        if (!this.#verify(request.headers, params)) {
            return { ack: { statusCode: 401, body: '' } };
        }
        // Обычный вебхук приходит XML; JSON приходит из serverless-обёртки,
        // которая уже разобрала XML (`parseWeChatXml`) и передала объект.
        const query = parseWeChatXml(request.rawBody) ?? this.#parseJsonPayload(request.rawBody);
        if (query === null) {
            return { ack: { statusCode: 400, body: '' } };
        }
        return { query };
    }

    /**
     * Разбирает тело, которое serverless-обёртка передала уже объектом
     * (`JSON.stringify` в ядре): это тот же разобранный XML WeChat.
     * @param body Тело запроса как строка JSON
     * @returns Payload WeChat или `null`, если JSON не похож на сообщение
     */
    #parseJsonPayload(body: string): IWeChatRequestContent | null {
        let parsed: unknown;
        try {
            parsed = JSON.parse(body);
        } catch {
            return null;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return null;
        }
        const payload = parsed as Record<string, unknown>;
        // Признак конверта WeChat: адресат и отправитель есть только у него.
        if (typeof payload.ToUserName !== 'string' || typeof payload.FromUserName !== 'string') {
            return null;
        }
        return payload as unknown as IWeChatRequestContent;
    }

    /**
     * GET-верификация URL: WeChat ждёт в ответ ровно `echostr`.
     * @param params Параметры строки запроса
     * @returns Ответ с `echostr`, 401 или `null`, если `echostr` нет
     */
    #handleVerification(params: IWeChatSignatureParams): IIngressResult | null {
        if (params.echostr === undefined) {
            return null;
        }
        if (!this.#verify({}, params)) {
            return { ack: { statusCode: 401, body: '' } };
        }
        return { ack: { statusCode: 200, body: params.echostr } };
    }

    /**
     * Принадлежит ли POST-запрос WeChat.
     *
     * XML-тело само по себе не признак: на общем эндпоинте может быть другая
     * XML-платформа. Своим запрос считаем при наличии параметров подписи или
     * полей конверта WeChat. Иначе — `null`, и запрос обработают дальше.
     * @param request Сырой запрос
     * @param params Параметры строки запроса
     * @returns `true`, если запрос похож на вебхук WeChat
     */
    #recognizes(request: IIngressRequest, params: IWeChatSignatureParams): boolean {
        // Serverless-обёртка передаёт разобранный XML объектом: конверт WeChat
        // (ToUserName/FromUserName) — достаточный признак своего запроса.
        if (this.#parseJsonPayload(request.rawBody) !== null) {
            return true;
        }
        const contentType = request.headers['content-type'];
        const type = Array.isArray(contentType) ? contentType[0] : contentType;
        const isXml =
            (typeof type === 'string' && /\b(?:text|application)\/xml\b/i.test(type)) ||
            request.rawBody.trimStart().startsWith('<xml');
        if (!isXml) {
            return false;
        }
        return (
            params.signature !== undefined ||
            this.#header(request.headers, SIGNATURE_HEADER) !== undefined ||
            (request.rawBody.includes('<ToUserName>') && request.rawBody.includes('<FromUserName>'))
        );
    }

    /**
     * Проверяет подпись. Значения берутся из query-параметров, а если транспорт
     * их туда не положил — из заголовков `x-wechat-*` (совместимость с прежним
     * слоем, который дублировал параметры в заголовки).
     * @param headers HTTP-заголовки запроса
     * @param params Параметры из URL
     * @returns `true`, если проверка выключена или подпись верна и свежа
     */
    #verify(headers: IIngressRequest['headers'], params: IWeChatSignatureParams): boolean {
        const token = this.#config.token();
        if (!token) {
            return true;
        }
        return verifyWeChatSignature(
            token,
            params.signature ?? this.#header(headers, SIGNATURE_HEADER),
            params.timestamp ?? this.#header(headers, TIMESTAMP_HEADER),
            params.nonce ?? this.#header(headers, NONCE_HEADER),
            this.#config.signatureMaxAge(),
        );
    }

    /**
     * Достаёт строковое значение заголовка.
     * @param headers HTTP-заголовки
     * @param name Имя заголовка в нижнем регистре
     * @returns Значение или `undefined`
     */
    #header(headers: IIngressRequest['headers'], name: string): string | undefined {
        const value = headers[name];
        const first = Array.isArray(value) ? value[0] : value;
        return typeof first === 'string' ? first : undefined;
    }
}
