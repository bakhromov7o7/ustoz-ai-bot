const { config } = require("./config");
const {
  ensureSuperadmin,
  findAnySuperadmin,
  findByTelegramUserId,
  touchKnownUser,
} = require("./repositories/users");
const { clearPendingAction } = require("./repositories/state");
const { sendMessage, getUpdates, answerCallbackQuery } = require("./services/telegram-api");
const { buildTelegramDisplayName, splitCommand, normalizeText } = require("./utils/text");
const { sleep } = require("./utils/time");

// Handlers
const { getRoleMenu, roleHelp, getIncomingVideo } = require("./handlers/shared");
const { handleCallbackQuery } = require("./handlers/callbacks");
const { handleGuestStart, handleApplicationSubmit } = require("./handlers/application");
const { handleSuperadminTextMessage, handleMakeEmployee } = require("./handlers/superadmin");
const {
  handleEmployeeTextMessage,
  handleVideoMessage,
  handleListEmployeeTopics,
  showEmployeeResults,
  showWeakStudents,
} = require("./handlers/employee");
const { handleStudentTextMessage, handleListStudentTopics, selectTopicForStudent } = require("./handlers/student");
const quizHandlers = require("./handlers/quiz");

class UstozBot {
  constructor() {
    this.offset = 0;
  }

  async start() {
    console.log("Ustoz AI bot started.");
    const { hasOpenAi } = require("./services/openai-service");
    console.log(`OpenAI configured: ${hasOpenAi() ? "yes" : "no"}`);

    while (true) {
      try {
        const updates = await getUpdates(this.offset);

        for (const update of updates) {
          this.offset = update.update_id + 1;

          try {
            await this.handleUpdate(update);
          } catch (error) {
            console.error("Update handling failed:", error);
          }
        }
      } catch (error) {
        console.error("Polling failed:", error);
        await sleep(config.pollRetryDelayMs);
      }
    }
  }

  async handleUpdate(update) {
    if (update.callback_query) {
      await this._handleCallbackQuery(update.callback_query);
      return;
    }

    const message = update.message;

    if (!message || !message.from || !message.chat) {
      return;
    }

    console.log(
      "[update]",
      JSON.stringify({
        updateId: update.update_id,
        chatId: message.chat.id,
        fromId: message.from.id,
        messageId: message.message_id,
        text: message.text || null,
        hasVideo: Boolean(getIncomingVideo(message)),
      }),
    );

    const actor = await this.resolveActor(message.from);

    // ── Guest (unregistered user) ──
    if (!actor) {
      const normalizedText = normalizeText(message.text || "");
      const isStart = message.text && splitCommand(message.text)?.command === "/start";

      if (isStart || normalizedText === "📝 ariza yuborish") {
        if (normalizedText === "📝 ariza yuborish") {
          await handleApplicationSubmit({ from: message.from, chatId: message.chat.id });
        } else {
          await handleGuestStart({ from: message.from, chatId: message.chat.id });
        }
        return;
      }

      await handleGuestStart({ from: message.from, chatId: message.chat.id });
      return;
    }

    // ── Registered user ──
    if (message.text) {
      const command = splitCommand(message.text);

      if (command) {
        await this.handleCommand({ actor, chatId: message.chat.id, command });
        return;
      }

      await this.handleTextMessage({ actor, chatId: message.chat.id, message });
      return;
    }

    if (getIncomingVideo(message)) {
      if (actor.role === "employee" || actor.role === "superadmin") {
        await handleVideoMessage({ actor, chatId: message.chat.id, message });
      } else {
        await sendMessage(message.chat.id, "Video qabul qilindi, lekin hozircha video yuklash faqat employee uchun ochiq.");
      }
      return;
    }

    await sendMessage(message.chat.id, "Hozircha text va video message bilan ishlayman.");
  }

  async resolveActor(from) {
    const profile = {
      telegramUserId: from.id,
      fullName: buildTelegramDisplayName(from),
      username: from.username || null,
    };

    if (config.superadminTelegramId && from.id === config.superadminTelegramId) {
      return ensureSuperadmin(profile);
    }

    if (!config.superadminTelegramId) {
      const existingSuperadmin = await findAnySuperadmin();

      if (!existingSuperadmin) {
        return ensureSuperadmin(profile);
      }
    }

    const existing = await findByTelegramUserId(from.id);

    if (!existing) {
      return null;
    }

    return touchKnownUser(profile);
  }

  async _handleCallbackQuery(callbackQuery) {
    console.log(
      "[callback]",
      JSON.stringify({
        callbackId: callbackQuery.id,
        fromId: callbackQuery.from?.id,
        data: callbackQuery.data || null,
      }),
    );

    if (!callbackQuery.from || !callbackQuery.message) {
      return;
    }

    const actor = await this.resolveActor(callbackQuery.from);

    if (!actor) {
      await answerCallbackQuery(callbackQuery.id, "Sizga ruxsat yo'q.");
      return;
    }

    await handleCallbackQuery({ callbackQuery, actor, botInstance: this });
  }

  async handleCommand({ actor, chatId, command }) {
    switch (command.command) {
      case "/start":
      case "/help":
        await sendMessage(chatId, roleHelp(actor.role), {
          reply_markup: getRoleMenu(actor.role),
        });
        return;

      case "/cancel":
        await clearPendingAction(actor.id);
        await sendMessage(chatId, "Kutilayotgan action bekor qilindi.", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;

      case "/makeemployee":
        await handleMakeEmployee({ actor, chatId, argsText: command.argsText });
        return;

      case "/topics":
        await handleListEmployeeTopics({ actor, chatId });
        return;

      case "/results":
        await showEmployeeResults({ actor, chatId });
        return;

      case "/weakstudents":
        await showWeakStudents({ actor, chatId });
        return;

      case "/mytopics":
        await handleListStudentTopics({ actor, chatId });
        return;

      case "/mistakes": {
        const { showStudentMistakes } = require("./handlers/student");
        await showStudentMistakes({ actor, chatId });
        return;
      }

      default:
        await sendMessage(chatId, "Noma'lum buyruq. /help ni yozib ko'ring.", {
          reply_markup: getRoleMenu(actor.role),
        });
    }
  }

  async handleTextMessage({ actor, chatId, message }) {
    if (actor.role === "superadmin") {
      const handled = await handleSuperadminTextMessage({ actor, chatId, message });
      if (!handled) {
        await handleEmployeeTextMessage({ actor, chatId, message });
      }
      return;
    }

    if (actor.role === "employee") {
      await handleEmployeeTextMessage({ actor, chatId, message });
      return;
    }

    if (actor.role === "student") {
      await handleStudentTextMessage({ actor, chatId, message, botInstance: this });
      return;
    }

    await sendMessage(chatId, roleHelp(actor.role));
  }

  // ── Quiz methods (delegated, kept on bot for cross-handler access) ──

  async startQuizFromActiveTopic({ actor, chatId }) {
    await quizHandlers.startQuizFromActiveTopic({ actor, chatId });
  }

  async startQuiz({ actor, chatId, topic, session, questionsOverride, introText }) {
    await quizHandlers.startQuiz({ actor, chatId, topic, session, questionsOverride, introText });
  }

  async handleQuizAnswer({ actor, chatId, topic, session, studentAnswer }) {
    await quizHandlers.handleQuizAnswer({ actor, chatId, topic, session, studentAnswer });
  }

  async startMistakePractice({ actor, chatId }) {
    await quizHandlers.startMistakePractice({ actor, chatId });
  }
}

module.exports = {
  UstozBot,
};
