const { config } = require("../config");
const { getUserState, setPendingAction, clearPendingAction, setActiveTopic } = require("../repositories/state");
const { getTopicByIdForEmployee, createTopic, listTopicsByEmployeeWithStats, assignTopicToStudent } = require("../repositories/topics");
const { findByTelegramUserId, listAllStudents } = require("../repositories/users");
const { saveTextMaterial, saveVideoMaterial } = require("../repositories/materials");
const { listEmployeeStudentStats, listRecentQuizResultsForEmployee } = require("../repositories/quiz");
const { sendMessage, sendChatAction } = require("../services/telegram-api");
const { hasOpenAi, transcribeMedia } = require("../services/openai-service");
const { getFile, downloadTelegramFile } = require("../services/telegram-api");
const { cleanText, normalizeText, parsePipeArgs } = require("../utils/text");
const { chunkText } = require("../utils/chunking");
const {
  getRoleMenu,
  formatEmployeeTopicList,
  formatEmployeeResults,
  formatWeakStudents,
  buildTopicInlineKeyboard,
  buildStudentPickerInlineKeyboard,
  getIncomingVideo,
  parseId,
} = require("./shared");

async function handleEmployeeTextMessage({ actor, chatId, message }) {
  const state = await getUserState(actor.id);
  const text = cleanText(message.text);
  const normalizedText = normalizeText(message.text);

  if (!text) {
    await sendMessage(chatId, "Text bo'sh ko'rinyapti.");
    return;
  }

  if (normalizedText === "yordam") {
    const { roleHelp } = require("./shared");
    await sendMessage(chatId, roleHelp(actor.role), { reply_markup: getRoleMenu(actor.role) });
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
    await handleListEmployeeTopics({ actor, chatId });
    return;
  }

  if (normalizedText === "aktiv mavzu") {
    await showEmployeeActiveTopic({ actor, chatId });
    return;
  }

  if (normalizedText === "natijalar") {
    await showEmployeeResults({ actor, chatId });
    return;
  }

  if (normalizedText === "kuchsiz studentlar") {
    await showWeakStudents({ actor, chatId });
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
      pendingTitle: title,
    });

    await sendMessage(
      chatId,
      `Mavzu yaratildi: #${topic.id} - ${topic.title}\n\nEndi dars materialini (text yoki video) yuboring:`,
      { reply_markup: getRoleMenu(actor.role) },
    );
    return;
  }

  if (state?.pending_action === "editing_topic_title" && state.pending_topic_id) {
    const { updateTopicTitle } = require("../repositories/topics");
    const newTitle = message.text.trim();
    if (newTitle.length > 200) {
      await sendMessage(chatId, "Nom juda uzun (max 200 belgi).", { reply_markup: getRoleMenu(actor.role) });
      return;
    }
    const updated = await updateTopicTitle(state.pending_topic_id, newTitle);
    await clearPendingAction(actor.id);
    if (updated) {
      await sendMessage(chatId, `Mavzu nomi o'zgartirildi: ${updated.title}`, { reply_markup: getRoleMenu(actor.role) });
    } else {
      await sendMessage(chatId, "Mavzu topilmadi.", { reply_markup: getRoleMenu(actor.role) });
    }
    return;
  }

  if (state?.pending_action === "confirm_delete_topic" && state.pending_topic_id) {
    if (normalizedText === "ha") {
      const { archiveTopic } = require("../repositories/topics");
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

  // Default: save text to active topic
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

async function handleVideoMessage({ actor, chatId, message }) {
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

  const transcriptStatus = await tryAutoTranscribeVideo({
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

async function tryAutoTranscribeVideo({ actor, chatId, topicId, title, video }) {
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

async function handleListEmployeeTopics({ actor, chatId }) {
  const state = await getUserState(actor.id);
  const topics = await listTopicsByEmployeeWithStats(actor.id);
  await sendMessage(chatId, formatEmployeeTopicList(topics, state?.active_topic_id || null), {
    reply_markup: buildTopicInlineKeyboard(topics, "employee") || getRoleMenu(actor.role),
  });
}

async function showEmployeeActiveTopic({ actor, chatId }) {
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

async function showEmployeeResults({ actor, chatId }) {
  const [stats, recentResults] = await Promise.all([
    listEmployeeStudentStats(actor.id),
    listRecentQuizResultsForEmployee(actor.id),
  ]);

  await sendMessage(chatId, formatEmployeeResults(stats, recentResults), {
    reply_markup: getRoleMenu(actor.role),
  });
}

async function showWeakStudents({ actor, chatId }) {
  const stats = await listEmployeeStudentStats(actor.id);
  await sendMessage(chatId, formatWeakStudents(stats), {
    reply_markup: getRoleMenu(actor.role),
  });
}

async function showAssignStudentPicker({ actor, chatId, topicId }) {
  const topic = await getTopicByIdForEmployee(topicId, actor.id);

  if (!topic) {
    await sendMessage(chatId, "Aktiv mavzu topilmadi. Mavzularimdan qayta tanlang.", {
      reply_markup: getRoleMenu(actor.role),
    });
    return;
  }

  const students = await listAllStudents();

  if (!students.length) {
    await sendMessage(chatId, "Hozircha student yo'q. Studentlar ariza yuborishini kuting.", {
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

async function assignActiveTopicToStudent({ actor, chatId, studentUserId }) {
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

  const students = await listAllStudents();
  const student = students.find((item) => Number(item.id) === Number(studentUserId)) || null;

  if (!student) {
    await sendMessage(chatId, "Student topilmadi.", {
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

module.exports = {
  assignActiveTopicToStudent,
  handleEmployeeTextMessage,
  handleListEmployeeTopics,
  handleVideoMessage,
  showAssignStudentPicker,
  showEmployeeActiveTopic,
  showEmployeeResults,
  showWeakStudents,
};
