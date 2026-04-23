const { config } = require("../config");
const { getLanguageMeta } = require("../services/openai-service");

// ── Menus ──────────────────────────────────────────────────

const SUPERADMIN_MENU = {
  keyboard: [
    [{ text: "Employee qo'shish" }, { text: "Yordam" }],
    [{ text: "Mavzu yaratish" }, { text: "Mavzularim" }],
    [{ text: "Natijalar" }, { text: "Kuchsiz studentlar" }],
    [{ text: "Aktiv mavzu" }, { text: "Bekor qilish" }],
  ],
  resize_keyboard: true,
};

const EMPLOYEE_MENU = {
  keyboard: [
    [{ text: "Mavzu yaratish" }, { text: "Mavzularim" }],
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

const GUEST_MENU = {
  keyboard: [
    [{ text: "📝 Ariza yuborish" }],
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

// ── Help text ──────────────────────────────────────────────

function roleHelp(role) {
  if (role === "superadmin") {
    return "Superadmin panel. O'zingiz employee qo'shishingiz hamda employee funksiyalarini to'liq bajarishingiz mumkin.";
  }

  if (role === "employee") {
    return "Employee panel. Mavzu yarating va natijalarni kuzating.";
  }

  return "Student panel. Mavzuni tanlang, savol bering va kerak bo'lsa soddaroq yoki misol bilan tushuntirishni tanlang.";
}

// ── Formatting ─────────────────────────────────────────────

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
    "Natijalar",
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

// ── Keyboards ──────────────────────────────────────────────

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

// ── Language helpers ───────────────────────────────────────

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
  const { normalizeText } = require("../utils/text");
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

// ── Misc helpers ───────────────────────────────────────────

function parseId(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function buildQuizQuestionMessage(question, totalQuestions) {
  return `${question.question_order}/${totalQuestions}-savol:\n${question.question_text}`;
}

function formatSourceSnippets({ question, chunks, languageCode }) {
  const { selectRelevantChunks } = require("../utils/chunking");
  const { shortText } = require("../utils/text");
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

module.exports = {
  GUEST_MENU,
  buildLanguageChoiceText,
  buildLanguageInlineKeyboard,
  buildMistakeActionsKeyboard,
  buildQuizQuestionMessage,
  buildStudentPickerInlineKeyboard,
  buildStudentQuickActionsKeyboard,
  buildTopicInlineKeyboard,
  formatEmployeeResults,
  formatEmployeeTopicList,
  formatMistakeSummary,
  formatSourceSnippets,
  formatTopicList,
  formatWeakStudents,
  getIncomingVideo,
  getPreferredLanguageCode,
  getRoleMenu,
  isVideoDocument,
  parseId,
  parseLanguageChoice,
  roleHelp,
  withSourceSnippets,
  buildQuizQuestionMessage,
};
