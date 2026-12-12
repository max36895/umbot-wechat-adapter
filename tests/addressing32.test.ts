/**
 * Контракт адресации umbot 3.2 у WeChat-адаптера.
 *
 * Official Account не имеет групповых чатов (разговор = пользователь, ключ
 * сессии — userId), а Customer Service API не возвращает идентификатор
 * сообщения и не умеет edit/delete: методы адресации честно отклоняются,
 * `bot.sendTo()` доставляет сообщение, но ссылку вернуть не может.
 */
global.fetch = jest.fn();

const sendTextMessage = jest.fn().mockResolvedValue({ errcode: 0, errmsg: 'ok' });

jest.mock('../src/API/WeChatRequest', () => ({
    WeChatRequest: jest.fn().mockImplementation(() => ({
        sendTextMessage,
        sendImage: jest.fn().mockResolvedValue({ errcode: 0, errmsg: 'ok' }),
        sendVoice: jest.fn().mockResolvedValue({ errcode: 0, errmsg: 'ok' }),
        getUserInfo: jest.fn().mockResolvedValue(null),
        uploadImage: jest.fn().mockResolvedValue(null),
        uploadVoice: jest.fn().mockResolvedValue(null),
    })),
    getErrorMsg: jest.fn(),
    getErrorToken: jest.fn(),
}));

import { AppContext, BaseBotController, Bot, BotUnsupportedError } from 'umbot';
import { sendDocument } from 'umbot/plugins';
import { T_WECHAT, WeChatAdapter } from '../src';
import { IWeChatRequestContent } from '../src';

const noopLogger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };

const request = (): IWeChatRequestContent => ({
    ToUserName: 'gh_account',
    FromUserName: 'open_id_1',
    CreateTime: 1700000000,
    MsgType: 'text',
    Content: 'Привет',
    MsgId: 1,
});

describe('WeChat 3.2: адресация сообщений', () => {
    let adapter: WeChatAdapter;

    beforeEach(() => {
        sendTextMessage.mockClear();
        adapter = new WeChatAdapter('token', { app_id: 'id', app_secret: 'secret' });
        adapter.init(new AppContext());
    });

    it('editMessage бросает BotUnsupportedError: платформа не умеет редактирование', async () => {
        const bot = new Bot();
        bot.setLogger(noopLogger);
        bot.use(adapter);
        await expect(
            bot.editMessage(
                { platform: T_WECHAT, userId: 'open_id_1', messageId: 1 },
                'Новый текст',
            ),
        ).rejects.toBeInstanceOf(BotUnsupportedError);
    });

    it('deleteMessage бросает BotUnsupportedError: платформа не умеет удаление', async () => {
        const bot = new Bot();
        bot.setLogger(noopLogger);
        bot.use(adapter);
        await expect(
            bot.deleteMessage({ platform: T_WECHAT, userId: 'open_id_1', messageId: 1 }),
        ).rejects.toBeInstanceOf(BotUnsupportedError);
    });

    it('sendTo доставляет сообщение через Customer Service API, но возвращает null: id сообщения платформа не отдаёт', async () => {
        const bot = new Bot();
        bot.setLogger(noopLogger);
        bot.use(adapter);
        const ref = await bot.sendTo({ platform: T_WECHAT, userId: 'open_id_1' }, 'Напоминание');
        expect(ref).toBeNull();
        expect(sendTextMessage).toHaveBeenCalledWith('open_id_1', 'Напоминание');
    });

    it('chatId не заполняется: разговор у Official Account — сам пользователь, ключ сессии прежний', async () => {
        const controller = new BaseBotController(new Bot().getAppContext());
        expect(await adapter.setQueryData(request(), controller)).toBe(true);
        expect(controller.chatId).toBeNull();
        expect(controller.threadId).toBeNull();
        expect(controller.userId).toBe('open_id_1');
    });

    it('ephemeral, typing и sendDocument честно сообщают об отсутствии возможности', async () => {
        const bot = new Bot();
        bot.setLogger(noopLogger);
        bot.use(adapter);

        await expect(
            bot.ephemeral({ platform: T_WECHAT, userId: 'open_id_1' }, 'Секрет'),
        ).rejects.toBeInstanceOf(BotUnsupportedError);
        expect(await bot.typing({ platform: T_WECHAT, userId: 'open_id_1' })).toBe(false);

        const controller = new BaseBotController(bot.getAppContext());
        controller.appType = T_WECHAT;
        controller.setApiFactory(() => adapter.createApi(controller));
        await expect(
            sendDocument(controller, { buffer: Buffer.from('pdf'), filename: 'a.pdf' }),
        ).rejects.toBeInstanceOf(BotUnsupportedError);
    });

    it('streaming работает в buffered fallback: текст уходит одним сообщением в finish', async () => {
        const bot = new Bot();
        bot.setLogger(noopLogger);
        bot.use(adapter);
        const stream = bot.streaming(
            { platform: T_WECHAT, userId: 'open_id_1' },
            { updateIntervalMs: 0 },
        );
        stream.append('Го');
        stream.append('тово');
        expect(sendTextMessage).not.toHaveBeenCalled();
        const ref = await stream.finish();
        // Customer Service API не возвращает id сообщения — ссылки нет,
        // но текст доставлен ровно один раз.
        expect(ref).toBeNull();
        expect(sendTextMessage).toHaveBeenCalledTimes(1);
        expect(sendTextMessage).toHaveBeenCalledWith('open_id_1', 'Готово');
    });
});
