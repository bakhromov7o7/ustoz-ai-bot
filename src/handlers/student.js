const { config } = require("../config");
const { getUserState, setActiveTopic, setPreferredLanguage, upsertStudentSession, getStudentSession } = require("../repositories/state");
const { getTopicById, listTopicsForStudent } = require("../repositories/topics");
const { getKnowledgeChunks, getTopicVideos, getTopicTexts } = require("../repositories/materials");
const { listStudentMistakes } = require("../repositories/quiz");
const { sendMessage, sendVideo, sendChatAction } = require("../services/telegram-api");
const { answerTopicQuestion, getLanguageMeta } = require("../services/openai-service");
const { normalizeText } = require("../utils/text");
const { isAffirmative, isQuizRequest, isUncertainAnswer } = require("../utils/text");
const {
  getRoleMenu,
  formatTopicList,
  formatMistakeSummary,
  buildTopicInlineKeyboard,
  buildLanguageInlineKeyboard,
  buildStudentQuickActionsKeyboard,
  buildMistakeActionsKeyboard,
  buildLanguageChoiceText,
  getPreferredLanguageCode,
  parseLanguageChoice,
  withSourceSnippets,
} = require("./shared");

async function handleStudentTextMessage({ actor, chatId, message, botInstance }) {
  const state = await getUserState(actor.id);
  const session = await getStudentSession(actor.id);
  const normalizedText = normalizeText(message.text);
  const activeTopicId = state?.active_topic_id || session?.topic_id;
  const languageCode = getPreferredLanguageCode(state);

  if (normalizedText === "yordam") {
    const { roleHelp } = require("./shared");
    await sendMessage(chatId, roleHelp(actor.role), { reply_markup: getRoleMenu(actor.role) });
    return;
  }

  if (normalizedText === "mavzularim") {
    await handleListStudentTopics({ actor, chatId });
    return;
  }

  if (normalizedText === "aktiv mavzu") {
    await showStudentActiveTopic({ actor, chatId });
    return;
  }

  if (normalizedText === "til tanlash") {
    await showLanguagePicker({ actor, chatId });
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
    await sendTopicSummary({ actor, chatId, languageCode });
    return;
  }

  if (normalizedText === "soddaroq tushuntir") {
    await reexplainLastStudentQuestion({ actor, chatId, languageCode, teachingMode: "simple" });
    return;
  }

  if (normalizedText === "misol bilan") {
    await reexplainLastStudentQuestion({ actor, chatId, languageCode, teachingMode: "example" });
    return;
  }

  if (normalizedText === "xatolarim") {
    await showStudentMistakes({ actor, chatId });
    return;
  }

  if (normalizedText === "test boshlash") {
    await botInstance.startQuizFromActiveTopic({ actor, chatId });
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

    await botInstance.startQuiz({ actor, chatId, topic, session });
    return;
  }

  if (session?.state === "quiz_active" && session.active_quiz_attempt_id) {
    await botInstance.handleQuizAnswer({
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

async function handleListStudentTopics({ actor, chatId }) {
  const topics = await listTopicsForStudent(actor.id);
  const msg = `${formatTopicList(topics, "Hozircha mavzu yo'q.")}\n\nTanlash uchun pastdagi tugmani bosing.`;
  await sendMessage(chatId, msg, {
    reply_markup: buildTopicInlineKeyboard(topics, "student") || getRoleMenu(actor.role),
  });
}

async function selectTopicForStudent({ actor, chatId, topicId }) {
  const topic = await getTopicById(topicId);

  if (!topic || topic.status !== "active") {
    await sendMessage(chatId, "Mavzu topilmadi yoki aktiv emas.");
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

async function showStudentActiveTopic({ actor, chatId }) {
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

async function showLanguagePicker({ actor, chatId }) {
  const state = await getUserState(actor.id);
  await sendMessage(chatId, buildLanguageChoiceText(getPreferredLanguageCode(state)), {
    reply_markup: buildLanguageInlineKeyboard(),
  });
}

async function getStudentTopicContext(actor) {
  const state = await getUserState(actor.id);
  const session = await getStudentSession(actor.id);
  const topicId = state?.active_topic_id || session?.topic_id;

  if (!topicId) {
    return { state, session, topic: null };
  }

  const topic = await getTopicById(topicId);
  return { state, session, topic };
}

async function buildTopicAnswer({ topic, question, languageCode, teachingMode = "normal", sourceQuery = question }) {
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

async function sendTopicSummary({ actor, chatId, languageCode }) {
  const { state, topic } = await getStudentTopicContext(actor);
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
    const answer = await buildTopicAnswer({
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

async function reexplainLastStudentQuestion({ actor, chatId, languageCode, teachingMode = "normal" }) {
  const { session, topic } = await getStudentTopicContext(actor);

  if (!topic || !session?.last_user_message) {
    await sendMessage(chatId, "Avval savol bering, keyin uni boshqa tilda qayta tushuntiraman.", {
      reply_markup: getRoleMenu(actor.role),
    });
    return;
  }

  try {
    await sendChatAction(chatId, "typing").catch(() => null);
    const answer = await buildTopicAnswer({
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

async function showStudentMistakes({ actor, chatId }) {
  const { state, topic } = await getStudentTopicContext(actor);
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

module.exports = {
  buildTopicAnswer,
  getStudentTopicContext,
  handleListStudentTopics,
  handleStudentTextMessage,
  reexplainLastStudentQuestion,
  selectTopicForStudent,
  sendTopicSummary,
  showStudentActiveTopic,
  showStudentMistakes,
};
