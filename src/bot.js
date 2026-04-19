const { config } = require("./config");
const {
  createManagedUser,
  ensureSuperadmin,
  findAnySuperadmin,
  findByTelegramUserId,
  listManagedUsersByRole,
  touchKnownUser,
} = require("./repositories/users");
const {
  assignTopicToStudent,
  createTopic,
  getTopicById,
  getTopicByIdForEmployee,
  listTopicsByEmployee,
  listTopicsByEmployeeWithStats,
  listTopicsForStudent,
  studentHasTopicAccess,
} = require("./repositories/topics");
const { getKnowledgeChunks, getTopicVideos, getTopicTexts, saveTextMaterial, saveVideoMaterial } = require("./repositories/materials");
const { clearPendingAction, getStudentSession, getUserState, setActiveTopic, setPendingAction, setPreferredLanguage, upsertStudentSession } = require("./repositories/state");
const {
  createQuizAttempt,
  finalizeAttempt,
  getAttemptById,
  getAttemptSummary,
  getNextUnansweredQuestion,
  listEmployeeStudentStats,
  listRecentQuizResultsForEmployee,
  listStudentMistakes,
  markReportSent,
  saveQuestionAnswer,
} = require("./repositories/quiz");
const { answerCallbackQuery, downloadTelegramFile, getFile, sendChatAction, sendMessage, sendVideo, getUpdates } = require("./services/telegram-api");
const {
  answerTopicQuestion,
  generateQuiz,
  generateQuizRecovery,
  getLanguageMeta,
  gradeQuizAnswer,
  hasOpenAi,
  transcribeMedia,
} = require("./services/openai-service");
const { chunkText, cleanText, selectRelevantChunks } = require("./utils/chunking");
const {
  buildTelegramDisplayName,
  isAffirmative,
  isQuizRequest,
  isUncertainAnswer,
  normalizeText,
  parsePipeArgs,
  shortText,
  splitCommand,
} = require("./utils/text");
const { sleep } = require("./utils/time");

const SUPERADMIN_MENU = {
  keyboard: [
    [{ text: "Employee qo'shish" }, { text: "Yordam" }],
    [{ text: "Mavzu yaratish" }, { text: "Mavzularim" }],
    [{ text: "Student qo'shish" }, { text: "Studentga biriktirish" }],
    [{ text: "Natijalar" }, { text: "Kuchsiz studentlar" }],
    [{ text: "Aktiv mavzu" }, { text: "Bekor qilish" }],
  ],
  resize_keyboard: true,
};

const EMPLOYEE_MENU = {
  keyboard: [
    [{ text: "Mavzu yaratish" }, { text: "Mavzularim" }],
    [{ text: "Student qo'shish" }, { text: "Studentga biriktirish" }],
    [{ text: "Natijalar" }, { text: "Kuchsiz studentlar" }],
    [{ text: "Aktiv mavzu" }, { text: "Bekor qilish" }],
    [{ text: "Yordam" }],
  ],
  resize_keyboard: true,
};

const STUDENT_MENU = {
  keyboard: [
    [{ text: "Mavzularim" }, { text: "Aktiv mavzu" }],
    [{ text: "Qisqacha tushuntir" }, { text: "Soddaroq tushuntir" }],
    [{ text: "Misol bilan" }, { text: "Test boshlash" }],
    [{ text: "Xatolarim" }, { text: "Til tanlash" }],
    [{ text: "Yordam" }],
  ],
  resize_keyboard: true,
};

function getRoleMenu(role) {
  if (role === "superadmin") {
    return SUPERADMIN_MENU;
  }

  if (role === "employee") {
    return EMPLOYEE_MENU;
  }

  return STUDENT_MENU;
}

function roleHelp(role) {
  if (role === "superadmin") {
    return "Superadmin panel. O'zingiz employee qo'shishingiz hamda employee funksiyalarini to'liq bajarishingiz mumkin.";
  }

  if (role === "employee") {
    return "Employee panel. Mavzu yarating, student biriktiring va natijalarni kuzating.";
  }

  return "Student panel. Mavzuni tanlang, savol bering va kerak bo'lsa soddaroq yoki misol bilan tushuntirishni tanlang.";
}

function formatTopicList(topics, emptyText) {
  if (!topics.length) {
    return emptyText;
  }

  return topics
    .map((topic) => `#${topic.id} - ${topic.title}${topic.description ? `\n${topic.description}` : ""}`)
    .join("\n\n");
}

function formatEmployeeTopicList(topics, activeTopicId) {
  if (!topics.length) {
    return "Hozircha mavzu yo'q. Avval 'Mavzu yaratish' tugmasini bosing.";
  }

  return topics
    .map((topic) => {
      const marker = activeTopicId === topic.id ? " [active]" : "";
      const stats = [
        `material: ${Number(topic.material_count || 0)}`,
        `video: ${Number(topic.video_count || 0)}`,
        `text/transcript: ${Number(topic.text_count || 0) + Number(topic.transcript_count || 0)}`,
        `student: ${Number(topic.student_count || 0)}`,
        `test: ${Number(topic.quiz_count || 0)}`,
      ].join(" | ");
      const avg = Number(topic.quiz_count || 0) > 0 ? `\nO'rtacha natija: ${topic.avg_percent}%` : "";
      return `#${topic.id} - ${topic.title}${marker}${topic.description ? `\n${topic.description}` : ""}\n${stats}${avg}`;
    })
    .join("\n\n");
}

function buildTopicInlineKeyboard(topics, mode) {
  if (!topics.length) {
    return null;
  }

  const prefix = mode === "employee" ? "employee_use_topic" : "student_select_topic";
  const buttonLabel = mode === "employee" ? "Aktiv qilish" : "Tanlash";

  return {
    inline_keyboard: topics.map((topic) => {
      if (mode === "employee") {
        return [
          { text: `${buttonLabel}: ${topic.title}`, callback_data: `${prefix}:${topic.id}` },
          { text: "✏️", callback_data: `edit_topic:${topic.id}` },
          { text: "🗑", callback_data: `del_topic:${topic.id}` }
        ];
      }
      return [
        { text: `${buttonLabel}: ${topic.title}`, callback_data: `${prefix}:${topic.id}` },
      ];
    }),
  };
}

function buildLanguageInlineKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "O'zbekcha", callback_data: "set_lang:uz" }],
      [{ text: "Русский", callback_data: "set_lang:ru" }],
      [{ text: "English", callback_data: "set_lang:en" }],
    ],
  };
}

function buildStudentQuickActionsKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "O'zbekcha", callback_data: "reexplain_last:uz" },
        { text: "Русский", callback_data: "reexplain_last:ru" },
        { text: "English", callback_data: "reexplain_last:en" },
      ],
      [
        { text: "Qisqacha", callback_data: "student_topic_summary" },
        { text: "Soddaroq", callback_data: "restyle_last:simple" },
        { text: "Misol bilan", callback_data: "restyle_last:example" },
      ],
      [
        { text: "Xatolarim", callback_data: "student_show_mistakes" },
        { text: "Test boshlash", callback_data: "student_quiz_start" },
      ],
    ],
  };
}

function buildStudentPickerInlineKeyboard(students) {
  if (!students.length) {
    return null;
  }

  return {
    inline_keyboard: students.map((student) => [
      {
        text: student.full_name,
        callback_data: `assign_student:${student.id}`,
      },
    ]),
  };
}

function buildMistakeActionsKeyboard({ canRetry = false, canStartQuiz = false }) {
  const rows = [];

  if (canRetry) {
    rows.unshift([{ text: "Xatolar bo'yicha qayta mashq", callback_data: "student_retry_mistakes" }]);
  }

  if (canStartQuiz) {
    rows.push([{ text: "Test boshlash", callback_data: "student_quiz_start" }]);
  }

  if (!rows.length) {
    rows.push([{ text: "Qisqacha", callback_data: "student_topic_summary" }]);
  }

  return {
    inline_keyboard: rows,
  };
}

function getPreferredLanguageCode(state) {
  const candidate = String(state?.preferred_language || "uz").toLowerCase();
  return ["uz", "ru", "en"].includes(candidate) ? candidate : "uz";
}

function buildLanguageChoiceText(languageCode = "uz") {
  const current = getLanguageMeta(languageCode).label;
  return [
    `Joriy til: ${current}`,
    "Qaysi tilda tushuntiray?",
    "На каком языке объяснять?",
    "Which language should I use?",
  ].join("\n");
}

function parseLanguageChoice(text) {
  const value = normalizeText(text);

  if (
    value.includes("uzbek") ||
    value.includes("o'zbek") ||
    value.includes("ozbek") ||
    value === "uz"
  ) {
    return "uz";
  }

  if (
    value.includes("russian") ||
    value.includes("russ") ||
    value.includes("rus") ||
    value.includes("рус") ||
    value === "ru"
  ) {
    return "ru";
  }

  if (
    value.includes("english") ||
    value.includes("ingliz") ||
    value === "en"
  ) {
    return "en";
  }

  return null;
}

function parseId(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function buildQuizQuestionMessage(question, totalQuestions) {
  return `${question.question_order}/${totalQuestions}-savol:\n${question.question_text}`;
}

function formatSourceSnippets({ question, chunks, languageCode }) {
  const relevantChunks = selectRelevantChunks(question, chunks, config.topicSourceSnippetLimit);

  if (!relevantChunks.length) {
    return "";
  }

  const language = getLanguageMeta(languageCode);

  return [
    "",
    `${language.sourcesTitle}:`,
    ...relevantChunks.map((chunk, index) => `${index + 1}. ${shortText(chunk, 240)}`),
  ].join("\n");
}

function withSourceSnippets({ answer, question, chunks, languageCode }) {
  const sourceText = formatSourceSnippets({ question, chunks, languageCode });
  return `${answer}${sourceText ? `\n\n${sourceText}` : ""}`;
}

function formatEmployeeResults(stats, recentResults) {
  if (!stats.length && !recentResults.length) {
    return "Hozircha studentlar yoki test natijalari yo'q.";
  }

  const totalStudents = stats.length;
  const testedStudents = stats.filter((item) => Number(item.attempt_count || 0) > 0).length;
  const totalAttempts = stats.reduce((sum, item) => sum + Number(item.attempt_count || 0), 0);
  const totalCorrect = stats.reduce((sum, item) => sum + Number(item.correct_answers || 0), 0);
  const totalAnswers = stats.reduce((sum, item) => sum + Number(item.total_answers || 0), 0);
  const overallPercent = totalAnswers ? ((totalCorrect / totalAnswers) * 100).toFixed(1) : "0.0";

  return [
    "Employee natijalari",
    `Studentlar: ${totalStudents}`,
    `Test topshirganlar: ${testedStudents}`,
    `Jami testlar: ${totalAttempts}`,
    `Umumiy aniqlik: ${overallPercent}%`,
    "",
    "Studentlar kesimida:",
    ...(stats.length
      ? stats.slice(0, 8).map((item) => {
          const attempts = Number(item.attempt_count || 0);
          const percent = Number(item.avg_percent || 0).toFixed(1);
          return `- ${item.full_name}: ${percent}% (${attempts} ta test)`;
        })
      : ["- Hali student yo'q."]),
    "",
    "So'nggi testlar:",
    ...(recentResults.length
      ? recentResults.slice(0, 6).map((item) => `- ${item.student_full_name} | ${item.topic_title} | ${item.correct_answers}/${item.total_questions} (${item.percent}%)`)
      : ["- Hali tugallangan test yo'q."]),
  ].join("\n");
}

function formatWeakStudents(stats) {
  const weakStudents = stats.filter(
    (item) => Number(item.attempt_count || 0) > 0 && Number(item.avg_percent || 0) < config.weakStudentThresholdPercent,
  );

  if (!weakStudents.length) {
    return `Hozircha ${config.weakStudentThresholdPercent}% dan past student topilmadi.`;
  }

  return [
    `Kuchsiz studentlar (< ${config.weakStudentThresholdPercent}%)`,
    ...weakStudents.map(
      (item) =>
        `- ${item.full_name}: ${Number(item.avg_percent || 0).toFixed(1)}% | testlar: ${Number(item.attempt_count || 0)} | telegram_id: ${item.telegram_user_id}`,
    ),
  ].join("\n");
}

function formatMistakeSummary(mistakes, languageCode) {
  const language = getLanguageMeta(languageCode);

  if (!mistakes.length) {
    return language.noMistakes;
  }

  return mistakes
    .map(
      (item, index) =>
        `${index + 1}. ${item.question_text}\n${language.yourAnswerLabel}: ${item.student_answer || "-"}\n${language.correctAnswerLabel}: ${item.expected_answer || "-"}`,
    )
    .join("\n\n");
}

function isVideoDocument(document) {
  return Boolean(document?.mime_type && String(document.mime_type).toLowerCase().startsWith("video/"));
}

function getIncomingVideo(message) {
  if (message.video) {
    return {
      fileId: message.video.file_id,
      fileUniqueId: message.video.file_unique_id,
      fileSize: message.video.file_size || 0,
      mimeType: "video/mp4",
      fileName: `video-${message.video.file_unique_id || message.video.file_id}.mp4`,
    };
  }

  if (isVideoDocument(message.document)) {
    const extension = String(message.document.file_name || "video.mp4").split(".").pop() || "mp4";
    return {
      fileId: message.document.file_id,
      fileUniqueId: message.document.file_unique_id,
      fileSize: message.document.file_size || 0,
      mimeType: message.document.mime_type || "video/mp4",
      fileName: message.document.file_name || `video-${message.document.file_unique_id || message.document.file_id}.${extension}`,
    };
  }

  return null;
}

class UstozBot {
  constructor() {
    this.offset = 0;
  }

  async start() {
    console.log("Ustoz AI bot started.");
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
      await this.handleCallbackQuery(update.callback_query);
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

    if (!actor) {
      await sendMessage(
        message.chat.id,
        "Siz hali botda ro'yxatdan o'tmagansiz. Employee yoki superadmin avval sizni qo'shsin.",
      );
      return;
    }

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
      await this.handleVideoMessage({ actor, chatId: message.chat.id, message });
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

  async handleCommand({ actor, chatId, command }) {
    switch (command.command) {
      case "/start":
      case "/help":
        await this.sendRoleMenu({ actor, chatId });
        return;

      case "/cancel":
        await clearPendingAction(actor.id);
        await sendMessage(chatId, "Kutilayotgan action bekor qilindi.", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;

      case "/makeemployee":
        await this.handleMakeEmployee({ actor, chatId, argsText: command.argsText });
        return;

      case "/addstudent":
        await this.handleAddStudent({ actor, chatId, argsText: command.argsText });
        return;

      case "/newtopic":
        await this.handleNewTopic({ actor, chatId, argsText: command.argsText });
        return;

      case "/topics":
        await this.handleListEmployeeTopics({ actor, chatId });
        return;

      case "/use":
        await this.handleUseTopic({ actor, chatId, argsText: command.argsText });
        return;

      case "/assigntopic":
        await this.handleAssignTopic({ actor, chatId, argsText: command.argsText });
        return;

      case "/results":
        await this.showEmployeeResults({ actor, chatId });
        return;

      case "/weakstudents":
        await this.showWeakStudents({ actor, chatId });
        return;

      case "/uploadvideo":
        await this.handlePrepareVideoUpload({ actor, chatId, argsText: command.argsText });
        return;

      case "/uploadtext":
        await this.handlePrepareTextUpload({ actor, chatId, argsText: command.argsText });
        return;

      case "/mytopics":
        await this.handleListStudentTopics({ actor, chatId });
        return;

      case "/topic":
        await this.handleSelectTopic({ actor, chatId, argsText: command.argsText });
        return;

      case "/mistakes":
        await this.showStudentMistakes({ actor, chatId });
        return;

      default:
        await sendMessage(chatId, "Noma'lum buyruq. /help ni yozib ko'ring.", {
          reply_markup: getRoleMenu(actor.role),
        });
    }
  }

  async sendRoleMenu({ actor, chatId, extraText }) {
    const parts = [];

    if (extraText) {
      parts.push(extraText);
    }

    parts.push(roleHelp(actor.role));

    await sendMessage(chatId, parts.join("\n\n"), {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async handleCallbackQuery(callbackQuery) {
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

    const [action, rawId] = String(callbackQuery.data || "").split(":");
    const topicId = parseId(rawId);

    if (action === "employee_use_topic" && topicId) {
      const topic = await getTopicByIdForEmployee(topicId, actor.id);

      if (!topic) {
        await answerCallbackQuery(callbackQuery.id, "Topic topilmadi.");
        return;
      }

      await setActiveTopic(actor.id, topic.id);
      await clearPendingAction(actor.id);
      await answerCallbackQuery(callbackQuery.id, "Aktiv qilindi.");
      await sendMessage(
        callbackQuery.message.chat.id,
        `Aktiv mavzu: #${topic.id} - ${topic.title}\nEndi text yoki video'ni oddiy yuboravering.`,
        { reply_markup: getRoleMenu(actor.role) },
      );
      return;
    }

    if (action === "del_topic" && topicId) {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "confirm_delete_topic",
        pendingTopicId: topicId,
      });
      await answerCallbackQuery(callbackQuery.id);
      await sendMessage(
        callbackQuery.message.chat.id,
        `Mavzuni haqiqatdan o'chirasizmi?\n(Tasdiqlash uchun 'ha' deb yozing, bekor qilish uchun 'Bekor qilish' tugmasini bosing)`,
        { reply_markup: getRoleMenu(actor.role) },
      );
      return;
    }

    if (action === "topic_ready") {
      await answerCallbackQuery(callbackQuery.id, "Mavzu to'liq tayyor.");
      await sendMessage(
        callbackQuery.message.chat.id,
        "Mavzu yakunlandi! Endi uni o'quvchilarga ko'rinadi va bemalol foydalanish mumkin.",
        { reply_markup: getRoleMenu(actor.role) }
      );
      return;
    }

    if (action === "edit_topic" && topicId) {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "editing_topic_title",
        pendingTopicId: topicId,
      });
      await answerCallbackQuery(callbackQuery.id);
      await sendMessage(
        callbackQuery.message.chat.id,
        `Mavzuning yangi nomini yuboring:`,
        { reply_markup: getRoleMenu(actor.role) },
      );
      return;
    }

    if (action === "student_select_topic" && topicId) {
      await answerCallbackQuery(callbackQuery.id, "Mavzu tanlandi.");
      await this.selectTopicForStudent({
        actor,
        chatId: callbackQuery.message.chat.id,
        topicId,
      });
      return;
    }

    if (action === "set_lang" && rawId) {
      const languageCode = String(rawId).toLowerCase();

      if (!["uz", "ru", "en"].includes(languageCode)) {
        await answerCallbackQuery(callbackQuery.id, "Til topilmadi.");
        return;
      }

      await setPreferredLanguage(actor.id, languageCode);
      const label = getLanguageMeta(languageCode).label;
      await answerCallbackQuery(callbackQuery.id, label);
      await sendMessage(
        callbackQuery.message.chat.id,
        `Tushuntirish tili saqlandi: ${label}`,
        {
          reply_markup: getRoleMenu(actor.role),
        },
      );
      return;
    }

    if (action === "assign_student" && topicId) {
      await answerCallbackQuery(callbackQuery.id, "Student biriktirilmoqda.");
      await this.assignActiveTopicToStudent({
        actor,
        chatId: callbackQuery.message.chat.id,
        studentUserId: topicId,
      });
      return;
    }

    if (action === "reexplain_last" && rawId) {
      const languageCode = String(rawId).toLowerCase();

      if (!["uz", "ru", "en"].includes(languageCode)) {
        await answerCallbackQuery(callbackQuery.id, "Til topilmadi.");
        return;
      }

      await setPreferredLanguage(actor.id, languageCode);
      await answerCallbackQuery(callbackQuery.id, `Tilda: ${getLanguageMeta(languageCode).label}`);
      await this.reexplainLastStudentQuestion({
        actor,
        chatId: callbackQuery.message.chat.id,
        languageCode,
      });
      return;
    }

    if (action === "restyle_last" && rawId) {
      const mode = String(rawId).toLowerCase();

      if (!["simple", "example"].includes(mode)) {
        await answerCallbackQuery(callbackQuery.id, "Rejim topilmadi.");
        return;
      }

      await answerCallbackQuery(callbackQuery.id, mode === "simple" ? "Soddalashtiraman." : "Misol bilan tushuntiraman.");
      await this.reexplainLastStudentQuestion({
        actor,
        chatId: callbackQuery.message.chat.id,
        languageCode: getPreferredLanguageCode(await getUserState(actor.id)),
        teachingMode: mode,
      });
      return;
    }

    if (action === "student_topic_summary") {
      await answerCallbackQuery(callbackQuery.id, "Qisqacha tushuntiraman.");
      await this.sendTopicSummary({
        actor,
        chatId: callbackQuery.message.chat.id,
      });
      return;
    }

    if (action === "student_quiz_start") {
      await answerCallbackQuery(callbackQuery.id, "Test boshlanmoqda.");
      await this.startQuizFromActiveTopic({
        actor,
        chatId: callbackQuery.message.chat.id,
      });
      return;
    }

    if (action === "student_show_mistakes") {
      await answerCallbackQuery(callbackQuery.id, "Xatolar ko'rsatilmoqda.");
      await this.showStudentMistakes({
        actor,
        chatId: callbackQuery.message.chat.id,
      });
      return;
    }

    if (action === "student_retry_mistakes") {
      await answerCallbackQuery(callbackQuery.id, "Xatolar bo'yicha mashq boshlanmoqda.");
      await this.startMistakePractice({
        actor,
        chatId: callbackQuery.message.chat.id,
      });
      return;
    }

    await answerCallbackQuery(callbackQuery.id, "Noma'lum action.");
  }

  async handleMakeEmployee({ actor, chatId, argsText }) {
    if (actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat superadmin uchun.");
      return;
    }

    if (!String(argsText || "").trim()) {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "adding_employee",
      });
      await sendMessage(chatId, "Employee ma'lumotini yuboring:\ntelegram_id | ism", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const [telegramIdRaw, fullName] = parsePipeArgs(argsText);
    const telegramUserId = parseId(telegramIdRaw);

    if (!telegramUserId || !fullName) {
      await sendMessage(chatId, "Format: /makeemployee <telegram_id> | <ism>");
      return;
    }

    const employee = await createManagedUser({
      telegramUserId,
      fullName,
      username: null,
      role: "employee",
      createdByUserId: actor.id,
    });

    await sendMessage(chatId, `Employee tayyor: ${employee.full_name} (${employee.telegram_user_id})`, {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async handleSuperadminTextMessage({ actor, chatId, message }) {
    const state = await getUserState(actor.id);
    const text = cleanText(message.text);
    const normalizedText = normalizeText(message.text);

    if (normalizedText === "yordam") {
      await this.sendRoleMenu({ actor, chatId });
      return true;
    }

    if (normalizedText === "employee qo'shish") {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "adding_employee",
      });
      await sendMessage(chatId, "1/1 Employee ma'lumotini yuboring:\ntelegram_id | ism", {
        reply_markup: getRoleMenu(actor.role),
      });
      return true;
    }

    if (state?.pending_action === "adding_employee") {
      const [telegramIdRaw, fullName] = parsePipeArgs(message.text);
      const telegramUserId = parseId(telegramIdRaw);

      if (!telegramUserId || !fullName) {
        await sendMessage(chatId, "Format: telegram_id | ism", {
          reply_markup: getRoleMenu(actor.role),
        });
        return true;
      }

      const employee = await createManagedUser({
        telegramUserId,
        fullName,
        username: null,
        role: "employee",
        createdByUserId: actor.id,
      });

      await clearPendingAction(actor.id);
      await this.sendRoleMenu({
        actor,
        chatId,
        extraText: `Employee qo'shildi: ${employee.full_name} (${employee.telegram_user_id})`,
      });
      return true;
    }

    return false;
  }

  async handleAddStudent({ actor, chatId, argsText }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat employee uchun.");
      return;
    }

    if (!String(argsText || "").trim()) {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "adding_student",
      });
      await sendMessage(chatId, "Student ma'lumotini yuboring:\ntelegram_id | ism", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const [telegramIdRaw, fullName] = parsePipeArgs(argsText);
    const telegramUserId = parseId(telegramIdRaw);

    if (!telegramUserId || !fullName) {
      await sendMessage(chatId, "Format: /addstudent <telegram_id> | <ism>");
      return;
    }

    const student = await createManagedUser({
      telegramUserId,
      fullName,
      username: null,
      role: "student",
      createdByUserId: actor.id,
    });

    await sendMessage(chatId, `Student qo'shildi: ${student.full_name} (${student.telegram_user_id})`, {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async handleNewTopic({ actor, chatId, argsText }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat employee uchun.");
      return;
    }

    if (!String(argsText || "").trim()) {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "creating_topic_title",
      });
      await sendMessage(chatId, "Yangi mavzu nomini yuboring.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const [title, description] = parsePipeArgs(argsText);

    if (!title) {
      await sendMessage(chatId, "Format: /newtopic <nom> | <izoh ixtiyoriy>");
      return;
    }

    const topic = await createTopic({
      employeeUserId: actor.id,
      title,
      description,
    });

    await setActiveTopic(actor.id, topic.id);
    await sendMessage(
      chatId,
      `Mavzu yaratildi va aktiv qilindi: #${topic.id} - ${topic.title}\nEndi text yoki video'ni oddiy yuboravering.`,
      {
        reply_markup: getRoleMenu(actor.role),
      },
    );
  }

  async handleListEmployeeTopics({ actor, chatId }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat employee uchun.");
      return;
    }

    const state = await getUserState(actor.id);
    const topics = await listTopicsByEmployeeWithStats(actor.id);
    await sendMessage(chatId, formatEmployeeTopicList(topics, state?.active_topic_id || null), {
      reply_markup: buildTopicInlineKeyboard(topics, "employee") || getRoleMenu(actor.role),
    });
  }

  async handleUseTopic({ actor, chatId, argsText }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat employee uchun.");
      return;
    }

    if (!String(argsText || "").trim()) {
      await this.handleListEmployeeTopics({ actor, chatId });
      return;
    }

    const topicId = parseId(argsText);

    if (!topicId) {
      await sendMessage(chatId, "Format: /use <topic_id>");
      return;
    }

    const topic = await getTopicByIdForEmployee(topicId, actor.id);

    if (!topic) {
      await sendMessage(chatId, "Topic topilmadi yoki sizga tegishli emas.");
      return;
    }

    await setActiveTopic(actor.id, topic.id);
    await clearPendingAction(actor.id);
    await sendMessage(
      chatId,
      `Aktiv mavzu: #${topic.id} - ${topic.title}\nEndi text yoki video'ni oddiy yuboravering.`,
      {
        reply_markup: getRoleMenu(actor.role),
      },
    );
  }

  async handleAssignTopic({ actor, chatId, argsText }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat employee uchun.");
      return;
    }

    if (!String(argsText || "").trim()) {
      const state = await getUserState(actor.id);

      if (!state?.active_topic_id) {
        await sendMessage(chatId, "Avval aktiv mavzuni tanlang. Mavzularim tugmasini bosing.", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;
      }

      await setPendingAction({
        userId: actor.id,
        pendingAction: "assigning_student_to_active_topic",
        pendingTopicId: state.active_topic_id,
      });
      await this.showAssignStudentPicker({
        actor,
        chatId,
        topicId: state.active_topic_id,
      });
      return;
    }

    const [studentTelegramIdRaw, topicIdRaw] = String(argsText || "").trim().split(/\s+/);
    const studentTelegramId = parseId(studentTelegramIdRaw);
    const topicId = parseId(topicIdRaw);

    if (!studentTelegramId || !topicId) {
      await sendMessage(chatId, "Format: /assigntopic <student_telegram_id> <topic_id>");
      return;
    }

    const topic = await getTopicByIdForEmployee(topicId, actor.id);

    if (!topic) {
      await sendMessage(chatId, "Bunday mavzu topilmadi yoki u sizga tegishli emas.");
      return;
    }

    const student = await findByTelegramUserId(studentTelegramId);

    if (!student || student.role !== "student") {
      await sendMessage(chatId, "Bunday student topilmadi.");
      return;
    }

    await assignTopicToStudent({
      studentUserId: student.id,
      topicId: topic.id,
      assignedByUserId: actor.id,
    });

    await sendMessage(chatId, `${student.full_name} ga #${topic.id} mavzu biriktirildi.`, {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async handlePrepareVideoUpload({ actor, chatId, argsText }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat employee uchun.");
      return;
    }

    const [topicIdRaw, title] = parsePipeArgs(argsText);
    const topicId = parseId(topicIdRaw);

    if (!topicId || !title) {
      await sendMessage(
        chatId,
        "Eski usul ham ishlaydi, lekin qulayroq yo'l:\n/use <topic_id>\nkeyin videoni oddiy yuboring.\n\nEski format: /uploadvideo <topic_id> | <sarlavha>",
      );
      return;
    }

    const topic = await getTopicByIdForEmployee(topicId, actor.id);

    if (!topic) {
      await sendMessage(chatId, "Topic topilmadi yoki u sizga tegishli emas.");
      return;
    }

    await setPendingAction({
      userId: actor.id,
      pendingAction: "awaiting_video",
      pendingTopicId: topic.id,
      pendingTitle: title,
    });

    await sendMessage(chatId, "Endi shu chatga video yuboring. Men DBga faqat Telegram file_id saqlayman.");
  }

  async handlePrepareTextUpload({ actor, chatId, argsText }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu buyruq faqat employee uchun.");
      return;
    }

    const [topicIdRaw, title] = parsePipeArgs(argsText);
    const topicId = parseId(topicIdRaw);

    if (!topicId || !title) {
      await sendMessage(
        chatId,
        "Eski usul ham ishlaydi, lekin qulayroq yo'l:\n/use <topic_id>\nkeyin textni oddiy yuboring.\n\nEski format: /uploadtext <topic_id> | <sarlavha>",
      );
      return;
    }

    const topic = await getTopicByIdForEmployee(topicId, actor.id);

    if (!topic) {
      await sendMessage(chatId, "Topic topilmadi yoki u sizga tegishli emas.");
      return;
    }

    await setPendingAction({
      userId: actor.id,
      pendingAction: "awaiting_text",
      pendingTopicId: topic.id,
      pendingTitle: title,
    });

    await sendMessage(chatId, "Endi shu chatga dars textini yoki transcriptni yuboring.");
  }

  async handleListStudentTopics({ actor, chatId }) {
    if (actor.role !== "student") {
      await sendMessage(chatId, "Bu buyruq faqat student uchun.");
      return;
    }

    const topics = await listTopicsForStudent(actor.id);
    const message = `${formatTopicList(topics, "Sizga hali mavzu biriktirilmagan.")}\n\nTanlash uchun pastdagi tugmani bosing.`;
    await sendMessage(chatId, message, {
      reply_markup: buildTopicInlineKeyboard(topics, "student") || getRoleMenu(actor.role),
    });
  }

  async handleSelectTopic({ actor, chatId, argsText }) {
    if (actor.role !== "student") {
      await sendMessage(chatId, "Bu buyruq faqat student uchun.");
      return;
    }

    if (!String(argsText || "").trim()) {
      await this.handleListStudentTopics({ actor, chatId });
      return;
    }

    const topicId = parseId(argsText);

    if (!topicId) {
      await sendMessage(chatId, "Format: /topic <topic_id>");
      return;
    }

    await this.selectTopicForStudent({ actor, chatId, topicId });
  }

  async selectTopicForStudent({ actor, chatId, topicId }) {
    const hasAccess = await studentHasTopicAccess(actor.id, topicId);

    if (!hasAccess) {
      await sendMessage(chatId, "Sizga bu mavzu biriktirilmagan.");
      return;
    }

    const topic = await getTopicById(topicId);

    if (!topic) {
      await sendMessage(chatId, "Mavzu topilmadi.");
      return;
    }

    await setActiveTopic(actor.id, topic.id);
    await upsertStudentSession({
      studentUserId: actor.id,
      topicId: topic.id,
      state: "asking",
      activeQuizAttemptId: null,
      questionCount: 0,
      lastUserMessage: null,
    });

    const videos = await getTopicVideos(topic.id);
    const texts = await getTopicTexts(topic.id);

    await sendMessage(
      chatId,
      [
        `Mavzu tanlandi: ${topic.title}`,
        topic.description ? topic.description : "",
        "",
        "Savol berishingiz mumkin.",
        "Xohlasangiz tilni ham tanlang.",
        "Tayyor tugmalar: Qisqacha tushuntir, Soddaroq tushuntir, Misol bilan, Test boshlash, Xatolarim.",
      ]
        .filter(Boolean)
        .join("\n"),
      {
        reply_markup: getRoleMenu(actor.role),
      },
    );

    for (const txt of texts) {
      if (txt.raw_text) {
        let textToSend = txt.raw_text;
        while (textToSend.length > 0) {
          const chunk = textToSend.slice(0, 4000);
          textToSend = textToSend.slice(4000);
          await sendMessage(chatId, chunk);
        }
      }
    }

    for (const video of videos) {
      if (video.telegram_file_id) {
        await sendVideo(chatId, video.telegram_file_id, video.title || topic.title);
      }
    }

    const state = await getUserState(actor.id);
    await sendMessage(chatId, buildLanguageChoiceText(getPreferredLanguageCode(state)), {
      reply_markup: buildLanguageInlineKeyboard(),
    });
  }

  async handleVideoMessage({ actor, chatId, message }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Video qabul qilindi, lekin hozircha video yuklash faqat employee uchun ochiq.");
      return;
    }

    const state = await getUserState(actor.id);
    let topicId = null;
    let title = null;

    if (state?.pending_action === "awaiting_video" && state.pending_topic_id) {
      topicId = state.pending_topic_id;
      title = state.pending_title || null;
    } else if (state?.active_topic_id) {
      const activeTopic = await getTopicByIdForEmployee(state.active_topic_id, actor.id);

      if (activeTopic) {
        topicId = activeTopic.id;
        title = message.caption || `Video ${new Date().toISOString()}`;
      }
    }

    if (!topicId) {
      await sendMessage(chatId, "Avval 'Mavzu yaratish' tugmasini bosing yoki 'Mavzularim' orqali mavzuni aktiv qiling.");
      return;
    }

    const video = getIncomingVideo(message);

    if (!video) {
      await sendMessage(chatId, "Video formati aniqlanmadi.");
      return;
    }

    await saveVideoMaterial({
      topicId,
      uploadedByUserId: actor.id,
      title,
      telegramFileId: video.fileId,
      telegramFileUniqueId: video.fileUniqueId,
      sourceChatId: message.chat.id,
      sourceMessageId: message.message_id,
    });

    if (state?.pending_action === "awaiting_video") {
      await clearPendingAction(actor.id);
      if (state.active_topic_id) {
        await setActiveTopic(actor.id, state.active_topic_id);
      }
    }

    const transcriptStatus = await this.tryAutoTranscribeVideo({
      actor,
      chatId,
      topicId,
      title,
      video,
    });

    const inlineKeyboard = {
      inline_keyboard: [
        [
          { text: "✅ Tayyor", callback_data: "topic_ready" },
          { text: "🗑 O'chirish", callback_data: `del_topic:${topicId}` }
        ]
      ]
    };

    await sendMessage(
      chatId,
      transcriptStatus + `\n\nMa'lumotlar saqlandi! Yana qo'shimcha material yuborishingiz ham mumkin.\nAgar barchasi tayyor bo'lsa "Tayyor" tugmasini bosing yoki o'chirishni tanlang.`,
      { reply_markup: inlineKeyboard }
    );
  }

  async tryAutoTranscribeVideo({ actor, chatId, topicId, title, video }) {
    const baseMessage = "Video saqlandi. DBga mp4 yozilmadi, faqat Telegram file_id va metadata saqlandi.";

    if (!hasOpenAi()) {
      return `${baseMessage}\nAI kalit ulanganida avtomatik transcript ham yaratiladi.`;
    }

    if (!video.fileSize || Number(video.fileSize) > config.telegramDownloadLimitBytes) {
      const maxMb = Math.round(config.telegramDownloadLimitBytes / (1024 * 1024));
      return `${baseMessage}\nAvtomatik transcript o'tkazib yuborildi: Telegram Bot API orqali ${maxMb} MB dan katta faylni yuklab bo'lmaydi. Shu video uchun text yoki transcriptni alohida yuboring.`;
    }

    try {
      await sendChatAction(chatId, "typing").catch(() => null);
      const file = await getFile(video.fileId);

      if (!file?.file_path) {
        throw new Error("Telegram file_path topilmadi");
      }

      const buffer = await downloadTelegramFile(file.file_path);
      const transcript = await transcribeMedia({
        fileBuffer: buffer,
        filename: video.fileName,
        mimeType: video.mimeType,
        prompt: "Educational lesson transcription. Keep terms accurate.",
      });
      const processedText = cleanText(transcript);
      const chunks = chunkText(processedText);

      if (!chunks.length) {
        throw new Error("Transcript bo'sh qaytdi");
      }

      await saveTextMaterial({
        topicId,
        uploadedByUserId: actor.id,
        title: `${title || "Video"} transcript`,
        rawText: transcript,
        processedText,
        chunks,
        materialType: "transcript",
      });

      return `${baseMessage}\nAvtomatik transcript ham yaratildi: ${chunks.length} ta knowledge chunk qo'shildi.`;
    } catch (error) {
      console.error("Auto transcription failed:", error);
      return `${baseMessage}\nAvtomatik transcript olinmadi. Xohlasangiz transcript yoki textni qo'lda yuboring.`;
    }
  }

  async handleTextMessage({ actor, chatId, message }) {
    if (actor.role === "superadmin") {
      const handled = await this.handleSuperadminTextMessage({ actor, chatId, message });
      if (!handled) {
        await this.handleEmployeeTextMessage({ actor, chatId, message });
      }
      return;
    }

    if (actor.role === "employee") {
      await this.handleEmployeeTextMessage({ actor, chatId, message });
      return;
    }

    if (actor.role === "student") {
      await this.handleStudentTextMessage({ actor, chatId, message });
      return;
    }

    await sendMessage(chatId, roleHelp(actor.role));
  }

  async showEmployeeActiveTopic({ actor, chatId }) {
    const state = await getUserState(actor.id);

    if (!state?.active_topic_id) {
      await sendMessage(chatId, "Aktiv mavzu yo'q. 'Mavzu yaratish' tugmasini bosing yoki Mavzularimdan tanlang.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const topic = await getTopicByIdForEmployee(state.active_topic_id, actor.id);

    if (!topic) {
      await sendMessage(chatId, "Aktiv mavzu topilmadi. Mavzularimdan qayta tanlang.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    await sendMessage(chatId, `Aktiv mavzu: #${topic.id} - ${topic.title}`, {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async showAssignStudentPicker({ actor, chatId, topicId }) {
    const topic = await getTopicByIdForEmployee(topicId, actor.id);

    if (!topic) {
      await sendMessage(chatId, "Aktiv mavzu topilmadi. Mavzularimdan qayta tanlang.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const students = await listManagedUsersByRole({
      createdByUserId: actor.id,
      role: "student",
    });

    if (!students.length) {
      await sendMessage(chatId, "Avval student qo'shing, keyin biriktirish osonlashadi.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    await sendMessage(
      chatId,
      `Qaysi studentga #${topic.id} - ${topic.title} mavzusini biriktiray? Pastdagi tugmadan tanlang yoki telegram ID yuboring.`,
      {
        reply_markup: buildStudentPickerInlineKeyboard(students),
      },
    );
  }

  async assignActiveTopicToStudent({ actor, chatId, studentUserId }) {
    const state = await getUserState(actor.id);
    const topicId = state?.pending_topic_id || state?.active_topic_id;

    if (!topicId) {
      await sendMessage(chatId, "Aktiv mavzu topilmadi. Avval mavzuni tanlang.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const topic = await getTopicByIdForEmployee(topicId, actor.id);

    if (!topic) {
      await clearPendingAction(actor.id);
      await sendMessage(chatId, "Mavzu topilmadi yoki sizga tegishli emas.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const students = await listManagedUsersByRole({
      createdByUserId: actor.id,
      role: "student",
    });
    const student = students.find((item) => Number(item.id) === Number(studentUserId)) || null;

    if (!student) {
      await sendMessage(chatId, "Student topilmadi yoki sizga tegishli emas.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    await assignTopicToStudent({
      studentUserId: student.id,
      topicId: topic.id,
      assignedByUserId: actor.id,
    });

    await clearPendingAction(actor.id);
    await sendMessage(chatId, `${student.full_name} ga #${topic.id} - ${topic.title} biriktirildi.`, {
      reply_markup: getRoleMenu(actor.role),
    });

    try {
      await sendMessage(
        student.telegram_user_id,
        `Sizga yangi mavzu biriktirildi: ${topic.title}\nBotga /start yuborib, Mavzularim bo'limidan tanlang.`,
      );
    } catch (error) {
      console.error("Student notification failed:", error);
    }
  }

  async showStudentActiveTopic({ actor, chatId }) {
    const state = await getUserState(actor.id);
    const session = await getStudentSession(actor.id);
    const topicId = state?.active_topic_id || session?.topic_id;

    if (!topicId) {
      await sendMessage(chatId, "Aktiv mavzu tanlanmagan. Mavzularim tugmasini bosing.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const topic = await getTopicById(topicId);

    if (!topic) {
      await sendMessage(chatId, "Aktiv mavzu topilmadi. Mavzularimdan qayta tanlang.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    await sendMessage(chatId, `Aktiv mavzu: #${topic.id} - ${topic.title}`, {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async showLanguagePicker({ actor, chatId }) {
    const state = await getUserState(actor.id);
    await sendMessage(chatId, buildLanguageChoiceText(getPreferredLanguageCode(state)), {
      reply_markup: buildLanguageInlineKeyboard(),
    });
  }

  async showEmployeeResults({ actor, chatId }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu bo'lim faqat employee uchun.");
      return;
    }

    const [stats, recentResults] = await Promise.all([
      listEmployeeStudentStats(actor.id),
      listRecentQuizResultsForEmployee(actor.id),
    ]);

    await sendMessage(chatId, formatEmployeeResults(stats, recentResults), {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async showWeakStudents({ actor, chatId }) {
    if (actor.role !== "employee" && actor.role !== "superadmin") {
      await sendMessage(chatId, "Bu bo'lim faqat employee uchun.");
      return;
    }

    const stats = await listEmployeeStudentStats(actor.id);
    await sendMessage(chatId, formatWeakStudents(stats), {
      reply_markup: getRoleMenu(actor.role),
    });
  }

  async getStudentTopicContext(actor) {
    const state = await getUserState(actor.id);
    const session = await getStudentSession(actor.id);
    const topicId = state?.active_topic_id || session?.topic_id;

    if (!topicId) {
      return {
        state,
        session,
        topic: null,
      };
    }

    const topic = await getTopicById(topicId);

    return {
      state,
      session,
      topic,
    };
  }

  async buildTopicAnswer({ topic, question, languageCode, teachingMode = "normal", sourceQuery = question }) {
    const chunks = await getKnowledgeChunks(topic.id);
    const answer = await answerTopicQuestion({
      topic,
      chunks,
      question,
      languageCode,
      teachingMode,
    });

    return withSourceSnippets({
      answer,
      question: sourceQuery,
      chunks,
      languageCode,
    });
  }

  async sendTopicSummary({ actor, chatId, languageCode }) {
    const { state, topic } = await this.getStudentTopicContext(actor);
    const resolvedLanguageCode = languageCode || getPreferredLanguageCode(state);

    if (!topic) {
      await sendMessage(chatId, "Avval mavzuni tanlang. Mavzularim tugmasini bosing.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const summaryPrompt = getLanguageMeta(resolvedLanguageCode).summaryPrompt;

    try {
      await sendChatAction(chatId, "typing").catch(() => null);
      const answer = await this.buildTopicAnswer({
        topic,
        question: summaryPrompt,
        languageCode: resolvedLanguageCode,
        teachingMode: "summary",
        sourceQuery: `${topic.title} ${topic.description || ""}`.trim(),
      });

      await sendMessage(chatId, answer, {
        reply_markup: buildStudentQuickActionsKeyboard(),
      });
    } catch (error) {
      console.error("Topic summary failed:", error);
      await sendMessage(chatId, "Qisqacha tushuntirishda xatolik bo'ldi.", {
        reply_markup: getRoleMenu(actor.role),
      });
    }
  }

  async reexplainLastStudentQuestion({ actor, chatId, languageCode, teachingMode = "normal" }) {
    const { session, topic } = await this.getStudentTopicContext(actor);

    if (!topic || !session?.last_user_message) {
      await sendMessage(chatId, "Avval savol bering, keyin uni boshqa tilda qayta tushuntiraman.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    try {
      await sendChatAction(chatId, "typing").catch(() => null);
      const answer = await this.buildTopicAnswer({
        topic,
        question: session.last_user_message,
        languageCode,
        teachingMode,
        sourceQuery: session.last_user_message,
      });

      await sendMessage(chatId, answer, {
        reply_markup: buildStudentQuickActionsKeyboard(),
      });
    } catch (error) {
      console.error("Reexplain failed:", error);
      await sendMessage(chatId, "Qayta tushuntirishda xatolik bo'ldi.", {
        reply_markup: getRoleMenu(actor.role),
      });
    }
  }

  async showStudentMistakes({ actor, chatId }) {
    if (actor.role !== "student") {
      await sendMessage(chatId, "Bu bo'lim faqat student uchun.");
      return;
    }

    const { state, topic } = await this.getStudentTopicContext(actor);
    const languageCode = getPreferredLanguageCode(state);
    const mistakes = await listStudentMistakes({
      studentUserId: actor.id,
      topicId: topic?.id || null,
      limit: config.studentMistakeLimit,
    });

    await sendMessage(chatId, formatMistakeSummary(mistakes, languageCode), {
      reply_markup: buildMistakeActionsKeyboard({
        canRetry: Boolean(topic && mistakes.length),
        canStartQuiz: Boolean(topic),
      }),
    });
  }

  async startMistakePractice({ actor, chatId }) {
    if (actor.role !== "student") {
      await sendMessage(chatId, "Bu bo'lim faqat student uchun.");
      return;
    }

    const { session, topic } = await this.getStudentTopicContext(actor);

    if (!topic) {
      await sendMessage(chatId, "Avval mavzuni tanlang. Mavzularim tugmasini bosing.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const mistakes = await listStudentMistakes({
      studentUserId: actor.id,
      topicId: topic.id,
      limit: config.quizQuestionCount,
    });

    if (!mistakes.length) {
      await sendMessage(chatId, "Bu mavzu bo'yicha qayta mashq qiladigan xatolar topilmadi.", {
        reply_markup: buildStudentQuickActionsKeyboard(),
      });
      return;
    }

    await this.startQuiz({
      actor,
      chatId,
      topic,
      session,
      questionsOverride: mistakes.map((item) => ({
        question: item.question_text,
        answer: item.expected_answer || "",
      })),
      introText: "Oldingi xatolar bo'yicha qayta mashq boshlandi.",
    });
  }

  async startQuizFromActiveTopic({ actor, chatId }) {
    const { session, topic } = await this.getStudentTopicContext(actor);

    if (!topic) {
      await sendMessage(chatId, "Avval mavzuni tanlang. Mavzularim tugmasini bosing.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    if (session?.state === "quiz_active" && session.active_quiz_attempt_id) {
      const currentQuestion = await getNextUnansweredQuestion(session.active_quiz_attempt_id);

      if (currentQuestion) {
        const attempt = await getAttemptById(session.active_quiz_attempt_id);
        await sendMessage(chatId, buildQuizQuestionMessage(currentQuestion, attempt.total_questions), {
          reply_markup: getRoleMenu(actor.role),
        });
        return;
      }
    }

    await this.startQuiz({
      actor,
      chatId,
      topic,
      session,
    });
  }

  async handleEmployeeTextMessage({ actor, chatId, message }) {
    const state = await getUserState(actor.id);
    const text = cleanText(message.text);
    const normalizedText = normalizeText(message.text);

    if (!text) {
      await sendMessage(chatId, "Text bo'sh ko'rinyapti.");
      return;
    }

    if (normalizedText === "yordam") {
      await this.sendRoleMenu({ actor, chatId });
      return;
    }

    if (normalizedText === "bekor qilish") {
      await clearPendingAction(actor.id);
      await sendMessage(chatId, "Action bekor qilindi.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    if (normalizedText === "mavzularim") {
      await this.handleListEmployeeTopics({ actor, chatId });
      return;
    }

    if (normalizedText === "aktiv mavzu") {
      await this.showEmployeeActiveTopic({ actor, chatId });
      return;
    }

    if (normalizedText === "natijalar") {
      await this.showEmployeeResults({ actor, chatId });
      return;
    }

    if (normalizedText === "kuchsiz studentlar") {
      await this.showWeakStudents({ actor, chatId });
      return;
    }

    if (normalizedText === "mavzu yaratish") {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "creating_topic_title",
      });
      await sendMessage(chatId, "Mavzuning qisqacha nomini yuboring (Masalan: 'Mustaqillik bayrami', Max 200 harf):", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    if (normalizedText === "student qo'shish") {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "adding_student",
      });
      await sendMessage(chatId, "1/1 Student ma'lumotini yuboring:\ntelegram_id | ism", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    if (normalizedText === "studentga biriktirish") {
      if (!state?.active_topic_id) {
        await sendMessage(chatId, "Avval aktiv mavzuni tanlang. Mavzularim tugmasini bosing.", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;
      }

      await setPendingAction({
        userId: actor.id,
        pendingAction: "assigning_student_to_active_topic",
        pendingTopicId: state.active_topic_id,
      });
      await this.showAssignStudentPicker({
        actor,
        chatId,
        topicId: state.active_topic_id,
      });
      return;
    }

    if (state?.pending_action === "creating_topic_title") {
      const title = message.text.trim();
      if (title.length > 200 || title.includes("\\n") || title.includes("\\r")) {
        await sendMessage(
          chatId,
          "Mavzu nomi juda uzun! Iltimos, bu yerga haqiqiy dars materialini tashlamang. Faqatgina qisqacha nom kiriting (Maks 200 belgi).",
          { reply_markup: getRoleMenu(actor.role) }
        );
        return;
      }

      const topic = await createTopic({
        employeeUserId: actor.id,
        title,
        description: null,
      });

      await setActiveTopic(actor.id, topic.id);
      await setPendingAction({
        userId: actor.id,
        pendingAction: "awaiting_text",
        pendingTopicId: topic.id,
        pendingTitle: topic.title,
      });
      
      await sendMessage(
        chatId,
        `Mavzu yaratildi: #${topic.id} - ${topic.title}\n\nAjoyib! Endi shu mavzuga oid dars matni va YouTube havolalarini pastga bitta xabar ko'rinishida jo'nating.`,
        { reply_markup: getRoleMenu(actor.role) }
      );
      return;
    }

    if (state?.pending_action === "editing_topic_title" && state.pending_topic_id) {
      const { updateTopicTitle } = require("./repositories/topics");
      const topic = await updateTopicTitle(state.pending_topic_id, message.text.trim());
      await clearPendingAction(actor.id);
      if (topic) {
        await sendMessage(chatId, `Mavzu nomi yangilandi: ${topic.title}`, { reply_markup: getRoleMenu(actor.role) });
      } else {
        await sendMessage(chatId, "Mavzu topilmadi.", { reply_markup: getRoleMenu(actor.role) });
      }
      return;
    }

    if (state?.pending_action === "confirm_delete_topic" && state.pending_topic_id) {
      if (normalizedText === "ha") {
        const { archiveTopic } = require("./repositories/topics");
        await archiveTopic(state.pending_topic_id);
        await clearPendingAction(actor.id);
        
        if (state.active_topic_id === state.pending_topic_id) {
          await setActiveTopic(actor.id, null);
        }
        
        await sendMessage(chatId, "Mavzu o'chirildi.", { reply_markup: getRoleMenu(actor.role) });
      } else {
        await clearPendingAction(actor.id);
        await sendMessage(chatId, "Mavzuni o'chirish bekor qilindi.", { reply_markup: getRoleMenu(actor.role) });
      }
      return;
    }

    if (state?.pending_action === "adding_student") {
      const [telegramIdRaw, fullName] = parsePipeArgs(message.text);
      const telegramUserId = parseId(telegramIdRaw);

      if (!telegramUserId || !fullName) {
        await sendMessage(chatId, "Format: telegram_id | ism", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;
      }

      const student = await createManagedUser({
        telegramUserId,
        fullName,
        username: null,
        role: "student",
        createdByUserId: actor.id,
      });

      await clearPendingAction(actor.id);
      await sendMessage(chatId, `Student qo'shildi: ${student.full_name} (${student.telegram_user_id})`, {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    if (state?.pending_action === "assigning_student_to_active_topic" && state.pending_topic_id) {
      const studentTelegramId = parseId(text);

      if (!studentTelegramId) {
        await sendMessage(chatId, "Faqat student telegram ID sini yuboring.", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;
      }

      const topic = await getTopicByIdForEmployee(state.pending_topic_id, actor.id);
      const student = await findByTelegramUserId(studentTelegramId);

      if (!topic) {
        await clearPendingAction(actor.id);
        await sendMessage(chatId, "Aktiv topic topilmadi. Qaytadan urinib ko'ring.", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;
      }

      if (!student || student.role !== "student") {
        await sendMessage(chatId, "Bunday student topilmadi.", {
          reply_markup: getRoleMenu(actor.role),
        });
        return;
      }

      await assignTopicToStudent({
        studentUserId: student.id,
        topicId: topic.id,
        assignedByUserId: actor.id,
      });

      await clearPendingAction(actor.id);
      await sendMessage(chatId, `${student.full_name} ga #${topic.id} mavzu biriktirildi.`, {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    if (normalizedText === "newtopic" || normalizedText === "/newtopic") {
      await setPendingAction({
        userId: actor.id,
        pendingAction: "creating_topic_title",
      });
      await sendMessage(chatId, "Mavzuning qisqacha nomini yuboring (Masalan: 'Mustaqillik bayrami', Max 200 harf):", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    let topicId = null;
    let title = null;

    if (state?.pending_action === "awaiting_text" && state.pending_topic_id) {
      topicId = state.pending_topic_id;
      title = state.pending_title || null;
    } else if (state?.active_topic_id) {
      const activeTopic = await getTopicByIdForEmployee(state.active_topic_id, actor.id);

      if (activeTopic) {
        topicId = activeTopic.id;
        title = `Text ${new Date().toISOString()}`;
      }
    }

    if (!topicId) {
      await sendMessage(
        chatId,
        "Avval mavzu yarating yoki tanlang.\nTugmalar: `Mavzu yaratish` yoki `Mavzularim`",
        {
          reply_markup: getRoleMenu(actor.role),
        },
      );
      return;
    }

    const chunks = chunkText(text);

    await saveTextMaterial({
      topicId,
      uploadedByUserId: actor.id,
      title,
      rawText: message.text,
      processedText: text,
      chunks,
    });

    if (state?.pending_action === "awaiting_text") {
      await clearPendingAction(actor.id);
      if (state.active_topic_id) {
        await setActiveTopic(actor.id, state.active_topic_id);
      }
    }

    const inlineKeyboard = {
      inline_keyboard: [
        [
          { text: "✅ Tayyor", callback_data: "topic_ready" },
          { text: "🗑 O'chirish", callback_data: `del_topic:${topicId}` }
        ]
      ]
    };

    await sendMessage(
      chatId,
      `Ma'lumotlar saqlandi! Yana qo'shimcha material yuborishingiz ham mumkin.\n\nAgar barchasi tayyor bo'lsa "Tayyor" tugmasini bosing yoki o'chirishni tanlang.`,
      { reply_markup: inlineKeyboard }
    );
  }

  async handleStudentTextMessage({ actor, chatId, message }) {
    const state = await getUserState(actor.id);
    const session = await getStudentSession(actor.id);
    const normalizedText = normalizeText(message.text);
    const activeTopicId = state?.active_topic_id || session?.topic_id;
    const languageCode = getPreferredLanguageCode(state);

    if (normalizedText === "yordam") {
      await this.sendRoleMenu({ actor, chatId });
      return;
    }

    if (normalizedText === "mavzularim") {
      await this.handleListStudentTopics({ actor, chatId });
      return;
    }

    if (normalizedText === "aktiv mavzu") {
      await this.showStudentActiveTopic({ actor, chatId });
      return;
    }

    if (normalizedText === "til tanlash") {
      await this.showLanguagePicker({ actor, chatId });
      return;
    }

    const explicitLanguageChoice = parseLanguageChoice(message.text);

    if (explicitLanguageChoice) {
      await setPreferredLanguage(actor.id, explicitLanguageChoice);
      await sendMessage(
        chatId,
        `Tushuntirish tili saqlandi: ${getLanguageMeta(explicitLanguageChoice).label}`,
        {
          reply_markup: getRoleMenu(actor.role),
        },
      );
      return;
    }

    if (normalizedText === "qisqacha tushuntir") {
      await this.sendTopicSummary({ actor, chatId, languageCode });
      return;
    }

    if (normalizedText === "soddaroq tushuntir") {
      await this.reexplainLastStudentQuestion({ actor, chatId, languageCode, teachingMode: "simple" });
      return;
    }

    if (normalizedText === "misol bilan") {
      await this.reexplainLastStudentQuestion({ actor, chatId, languageCode, teachingMode: "example" });
      return;
    }

    if (normalizedText === "xatolarim") {
      await this.showStudentMistakes({ actor, chatId });
      return;
    }

    if (normalizedText === "test boshlash") {
      await this.startQuizFromActiveTopic({ actor, chatId });
      return;
    }

    if (!activeTopicId) {
      await sendMessage(chatId, "Avval Mavzularim tugmasini bosing va mavzuni tanlang.", {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }

    const topic = await getTopicById(activeTopicId);

    if (!topic) {
      await sendMessage(chatId, "Active topic topilmadi.");
      return;
    }

    if (session?.state === "quiz_pending") {
      if (!isAffirmative(message.text)) {
        await upsertStudentSession({
          studentUserId: actor.id,
          topicId: activeTopicId,
          state: "asking",
          activeQuizAttemptId: null,
          questionCount: session.question_count || 0,
          lastUserMessage: message.text,
        });

        await sendMessage(chatId, "Mayli, unda savollar berishda davom eting.");
        return;
      }

      await this.startQuiz({ actor, chatId, topic, session });
      return;
    }

    if (session?.state === "quiz_active" && session.active_quiz_attempt_id) {
      await this.handleQuizAnswer({
        actor,
        chatId,
        topic,
        session,
        studentAnswer: message.text,
      });
      return;
    }

    if (isQuizRequest(message.text)) {
      await upsertStudentSession({
        studentUserId: actor.id,
        topicId: activeTopicId,
        state: "quiz_pending",
        activeQuizAttemptId: null,
        questionCount: session?.question_count || 0,
        lastUserMessage: message.text,
      });

      await sendMessage(chatId, "5 ta test savolini boshlaymi? Agar ha bo'lsa, 'ha' deb yozing.");
      return;
    }

    const chunks = await getKnowledgeChunks(activeTopicId);
    let answer;

    try {
      await sendChatAction(chatId, "typing").catch(() => null);
      answer = withSourceSnippets({
        answer: await answerTopicQuestion({
          topic,
          chunks,
          question: message.text,
          languageCode,
        }),
        question: message.text,
        chunks,
        languageCode,
      });
    } catch (error) {
      console.error("Topic answer failed:", error);
      await sendMessage(chatId, "AI javobini olishda xatolik bo'ldi. Bir ozdan keyin qayta urinib ko'ring.");
      return;
    }

    const nextCount = (session?.question_count || 0) + 1;

    await upsertStudentSession({
      studentUserId: actor.id,
      topicId: activeTopicId,
      state: "asking",
      activeQuizAttemptId: null,
      questionCount: nextCount,
      lastUserMessage: message.text,
    });

    await sendMessage(
      chatId,
      answer,
      {
        reply_markup: buildStudentQuickActionsKeyboard(),
      },
    );
  }

  async startQuiz({ actor, chatId, topic, session, questionsOverride = null, introText = "" }) {
    const state = await getUserState(actor.id);
    const languageCode = getPreferredLanguageCode(state);
    let questions;

    if (Array.isArray(questionsOverride) && questionsOverride.length) {
      questions = questionsOverride.slice(0, config.quizQuestionCount);
    } else {
      const chunks = await getKnowledgeChunks(topic.id);

      try {
        await sendChatAction(chatId, "typing").catch(() => null);
        questions = await generateQuiz({
          topic,
          chunks,
          count: config.quizQuestionCount,
          languageCode,
        });
      } catch (error) {
        console.error("Quiz generation failed:", error);
        await sendMessage(chatId, "Quiz yaratishda xatolik bo'ldi. Keyinroq yana urinib ko'ring.");
        return;
      }
    }

    if (!questions.length) {
      await sendMessage(
        chatId,
        "Quiz yaratish uchun yetarli text material topilmadi. Employee avval transcript yoki text yuklasin.",
      );
      return;
    }

    const attempt = await createQuizAttempt({
      studentUserId: actor.id,
      topicId: topic.id,
      employeeUserId: topic.employee_user_id,
      questions,
    });

    await upsertStudentSession({
      studentUserId: actor.id,
      topicId: topic.id,
      state: "quiz_active",
      activeQuizAttemptId: attempt.id,
      questionCount: session?.question_count || 0,
      lastUserMessage: null,
    });

    const firstQuestion = await getNextUnansweredQuestion(attempt.id);
    await sendMessage(
      chatId,
      `${introText ? `${introText}\n\n` : ""}Quiz boshlandi. 1/${attempt.total_questions}\n\n${buildQuizQuestionMessage(firstQuestion, attempt.total_questions)}`,
      {
        reply_markup: getRoleMenu(actor.role),
      },
    );
  }

  async handleQuizAnswer({ actor, chatId, topic, session, studentAnswer }) {
    const attempt = await getAttemptById(session.active_quiz_attempt_id);
    const state = await getUserState(actor.id);
    const languageCode = getPreferredLanguageCode(state);

    if (!attempt) {
      await upsertStudentSession({
        studentUserId: actor.id,
        topicId: topic.id,
        state: "asking",
        activeQuizAttemptId: null,
        questionCount: session.question_count || 0,
        lastUserMessage: studentAnswer,
      });
      await sendMessage(chatId, "Active quiz topilmadi. Qaytadan 'savollarim tugadi' deb yozing.");
      return;
    }

    const currentQuestion = await getNextUnansweredQuestion(attempt.id);

    if (!currentQuestion) {
      await this.finishQuiz({ actor, chatId, attemptId: attempt.id, topicId: topic.id, questionCount: session.question_count || 0 });
      return;
    }

    const uncertainAnswer = isUncertainAnswer(studentAnswer);
    let grade;
    let recoveryText = "";

    if (uncertainAnswer) {
      grade = {
        correct: false,
        feedback: getLanguageMeta(languageCode).uncertainFeedback,
      };

      try {
        await sendChatAction(chatId, "typing").catch(() => null);
        const chunks = await getKnowledgeChunks(topic.id);
        recoveryText = await generateQuizRecovery({
          topic,
          chunks,
          question: currentQuestion.question_text,
          expectedAnswer: currentQuestion.expected_answer,
          languageCode,
        });
      } catch (error) {
        console.error("Quiz recovery generation failed:", error);
        recoveryText = `${getLanguageMeta(languageCode).correctAnswerLabel}: ${currentQuestion.expected_answer}`;
      }
    } else {
      try {
        grade = await gradeQuizAnswer({
          topicTitle: topic.title,
          question: currentQuestion.question_text,
          expectedAnswer: currentQuestion.expected_answer,
          studentAnswer,
          languageCode,
        });
      } catch (error) {
        console.error("Quiz grading failed:", error);
        await sendMessage(chatId, "Javobni tekshirishda xatolik bo'ldi. Iltimos, shu javobni yana yuboring.");
        return;
      }
    }

    await saveQuestionAnswer({
      questionId: currentQuestion.id,
      studentAnswer,
      isCorrect: grade.correct,
      feedbackText: [grade.feedback, recoveryText].filter(Boolean).join("\n\n"),
    });

    if (currentQuestion.question_order >= attempt.total_questions) {
      await sendMessage(
        chatId,
        `${currentQuestion.question_order}/${attempt.total_questions} qabul qilindi.\n${grade.feedback}${recoveryText ? `\n\n${recoveryText}` : ""}`,
        {
          reply_markup: getRoleMenu(actor.role),
        },
      );
      await this.finishQuiz({ actor, chatId, attemptId: attempt.id, topicId: topic.id, questionCount: session.question_count || 0 });
      return;
    }

    const nextQuestion = await getNextUnansweredQuestion(attempt.id);

    if (!nextQuestion) {
      await sendMessage(
        chatId,
        `${currentQuestion.question_order}/${attempt.total_questions} qabul qilindi.\n${grade.feedback}${recoveryText ? `\n\n${recoveryText}` : ""}`,
        {
          reply_markup: getRoleMenu(actor.role),
        },
      );
      await this.finishQuiz({ actor, chatId, attemptId: attempt.id, topicId: topic.id, questionCount: session.question_count || 0 });
      return;
    }

    await sendMessage(
      chatId,
      `${currentQuestion.question_order}/${attempt.total_questions} qabul qilindi.\n${grade.feedback}${recoveryText ? `\n\n${recoveryText}` : ""}\n\nKeyingi savol:\n${buildQuizQuestionMessage(nextQuestion, attempt.total_questions)}`,
      {
        reply_markup: getRoleMenu(actor.role),
      },
    );
  }

  async finishQuiz({ actor, chatId, attemptId, topicId, questionCount }) {
    const finalized = await finalizeAttempt(attemptId);
    const summary = await getAttemptSummary(attemptId);

    await upsertStudentSession({
      studentUserId: actor.id,
      topicId,
      state: "asking",
      activeQuizAttemptId: null,
      questionCount,
      lastUserMessage: null,
    });

    if (!summary.attempt) {
      await sendMessage(chatId, "Quiz tugadi, lekin summary topilmadi.");
      return;
    }

    await sendMessage(
      chatId,
      `Test yakunlandi. Natija: ${finalized.correct_answers} / ${finalized.total_questions} to'g'ri.\nXohlasangiz Xatolarim tugmasi orqali xatolarni ko'rib, qayta mashq qilishingiz mumkin.`,
      {
        reply_markup: buildStudentQuickActionsKeyboard(),
      },
    );

    const employeeChatId = summary.attempt.employee_telegram_user_id;
    const mistakes = summary.questions
      .filter((item) => item.is_correct === false)
      .map((item) => `${item.question_order}. ${item.question_text}\nJavob: ${item.student_answer || "-"}`)
      .join("\n\n");

    const reportText = [
      "Student test natijasi",
      `Student: ${summary.attempt.student_full_name}`,
      `Mavzu: ${summary.attempt.topic_title}`,
      `Natija: ${summary.attempt.correct_answers} / ${summary.attempt.total_questions}`,
      summary.attempt.finished_at ? `Tugagan vaqti: ${new Date(summary.attempt.finished_at).toISOString()}` : "",
      mistakes ? `Xato javoblar:\n${mistakes}` : "Barcha javoblar to'g'ri.",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      await sendMessage(employeeChatId, reportText);
      await markReportSent(attemptId);
    } catch (error) {
      console.error("Employee report sending failed:", error);
      await sendMessage(
        chatId,
        "Natija saqlandi, lekin employee ga yuborib bo'lmadi. Employee botni avval start qilgan bo'lishi kerak.",
      );
    }
  }
}

module.exports = {
  UstozBot,
};
