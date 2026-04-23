const { config } = require("../config");
const { scoreAnswerOverlap, selectRelevantChunks } = require("../utils/chunking");
const { extractJsonCandidate, shortText } = require("../utils/text");

function getLanguageMeta(languageCode = "uz") {
  const map = {
    uz: {
      label: "O'zbekcha",
      instruction: "Javobni o'zbek tilida yoz.",
      summaryPrompt: "Mavzuni qisqacha, sodda va tushunarli qilib tushuntir.",
      simplePrompt: "Shu savolga juda sodda, oson va bola ham tushunadigan tilda javob ber.",
      examplePrompt: "Shu savolga hayotiy va esda qoladigan 1-2 ta misol bilan javob ber.",
      noMaterial: "Bu mavzu uchun hali text yoki transcript yuklanmagan. Employee avval text material ham yuborsin.",
      fallbackTitle: "Topilgan material",
      fallbackLead: "AI hozircha ulanmagan, shuning uchun mavzu ichidagi eng yaqin materialni ko'rsatdim.",
      fallbackQuestion: "Savol",
      sourcesTitle: "Manba parchalari",
      noMistakes: "Bu mavzu bo'yicha hozircha xato topilmadi.",
      yourAnswerLabel: "Sizning javobingiz",
      correctAnswerLabel: "To'g'ri javob",
      uncertainFeedback: "Mayli, avval qisqa tushuntiraman.",
      selfCheckTitle: "Endi shu tushuntirish bo'yicha 2 ta yengil savol",
      quizFallbackQuestion: "Ushbu dars parchasi nimani tushuntiryapti?",
      feedbackGood: "Javob asosiy mazmunga yaqin.",
      feedbackBad: "Javobda asosiy mazmun yetarli emas.",
    },
    ru: {
      label: "Русский",
      instruction: "Отвечай на русском языке.",
      summaryPrompt: "Кратко, просто и понятно объясни тему.",
      simplePrompt: "Ответь очень просто, понятным и легким языком, как для ученика.",
      examplePrompt: "Ответь с 1-2 жизненными и запоминающимися примерами.",
      noMaterial: "Для этой темы пока не загружен текст или транскрипт. Сначала employee должен отправить текстовый материал.",
      fallbackTitle: "Найденный материал",
      fallbackLead: "AI пока недоступен, поэтому я показал самый близкий материал по теме.",
      fallbackQuestion: "Вопрос",
      sourcesTitle: "Фрагменты источника",
      noMistakes: "По этой теме пока не найдено ошибок.",
      yourAnswerLabel: "Ваш ответ",
      correctAnswerLabel: "Правильный ответ",
      uncertainFeedback: "Ничего, сначала коротко объясню.",
      selfCheckTitle: "Теперь 2 легких вопроса по этому объяснению",
      quizFallbackQuestion: "Что объясняет этот фрагмент урока?",
      feedbackGood: "Ответ близок к основной сути.",
      feedbackBad: "В ответе недостаточно основной сути.",
    },
    en: {
      label: "English",
      instruction: "Answer in English.",
      summaryPrompt: "Explain the topic briefly, simply, and clearly.",
      simplePrompt: "Answer in a very simple, easy, student-friendly way.",
      examplePrompt: "Answer with 1-2 clear real-life examples.",
      noMaterial: "No text or transcript has been uploaded for this topic yet. The employee should send text material first.",
      fallbackTitle: "Relevant material",
      fallbackLead: "AI is not connected right now, so I showed the closest material inside the topic.",
      fallbackQuestion: "Question",
      sourcesTitle: "Source snippets",
      noMistakes: "No mistakes found for this topic yet.",
      yourAnswerLabel: "Your answer",
      correctAnswerLabel: "Correct answer",
      uncertainFeedback: "No problem, let me explain it first.",
      selfCheckTitle: "Now 2 easy questions based on this explanation",
      quizFallbackQuestion: "What does this lesson fragment explain?",
      feedbackGood: "The answer is close to the main idea.",
      feedbackBad: "The answer misses the main idea.",
    },
  };

  return map[languageCode] || map.uz;
}

function getApiKey() {
  return config.groqApiKey || config.openAiApiKey || "";
}

function hasOpenAi() {
  return Boolean(getApiKey());
}

function getTeachingModeInstruction(mode, language) {
  if (mode === "summary") {
    return language.summaryPrompt;
  }

  if (mode === "simple") {
    return language.simplePrompt;
  }

  if (mode === "example") {
    return language.examplePrompt;
  }

  return "Javobni foydali, aniq va darsga yopishgan holda yoz.";
}

function extractResponseText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return cleanThinkingFromResponse(data.output_text.trim());
  }

  const parts = [];

  for (const item of data?.output || []) {
    // Skip reasoning/thinking blocks — only take 'message' type
    if (item?.type === "reasoning" || item?.role === "reasoning") {
      continue;
    }

    for (const content of item?.content || []) {
      // Skip thinking-type content blocks
      if (content?.type === "thinking" || content?.type === "reasoning") {
        continue;
      }

      if (typeof content?.text === "string" && content.text.trim()) {
        parts.push(content.text.trim());
      }
    }
  }

  const raw = parts.join("\n").trim();
  return cleanThinkingFromResponse(raw);
}

function cleanThinkingFromResponse(text) {
  if (!text) return text;

  // Remove <think>...</think> or <thinking>...</thinking> blocks
  let cleaned = text
    .replace(/<think[^>]*>[\s\S]*?<\/think[^>]*>/gi, "")
    .replace(/<thinking[^>]*>[\s\S]*?<\/thinking[^>]*>/gi, "")
    .trim();

  // Remove lines that look like internal reasoning (common patterns)
  const lines = cleaned.split("\n");
  const filteredLines = [];
  let skipMode = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip lines that are clearly AI reasoning/meta-commentary
    if (
      /^(User asks|Need to|I should|Let me|I need to|I'll|The user|Thinking:)/i.test(trimmed) &&
      filteredLines.length === 0
    ) {
      skipMode = true;
      continue;
    }

    // Once we hit actual content, stop skipping
    if (skipMode && trimmed.length > 0 && !/^(User asks|Need to|I should|Let me|I need to|I'll|The user|Thinking:)/i.test(trimmed)) {
      skipMode = false;
    }

    if (!skipMode) {
      filteredLines.push(line);
    }
  }

  return filteredLines.join("\n").trim() || cleaned;
}

async function requestText({ systemPrompt, userPrompt, reasoningEffort = "low" }) {
  const response = await fetch(`${config.openAiApiBase}/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${getApiKey()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: config.openAiModel,
      reasoning: {
        effort: reasoningEffort,
      },
      input: [
        {
          role: "system",
          content: [
            {
              type: "input_text",
              text: systemPrompt,
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: userPrompt,
            },
          ],
        },
      ],
    }),
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    const message = data?.error?.message || response.statusText || "OpenAI request failed";
    throw new Error(`OpenAI request failed: ${message}`);
  }

  const output = extractResponseText(data);

  if (!output) {
    throw new Error("OpenAI returned an empty response");
  }

  return output;
}

function buildFallbackAnswer(question, relevantChunks, languageCode) {
  const language = getLanguageMeta(languageCode);

  if (!relevantChunks.length) {
    return language.noMaterial;
  }

  const snippet = relevantChunks.map((chunk, index) => `${index + 1}. ${shortText(chunk, 220)}`).join("\n");

  return [
    language.fallbackLead,
    `${language.fallbackQuestion}: ${question}`,
    "",
    `${language.fallbackTitle}:`,
    snippet,
  ].join("\n");
}

function buildFallbackQuiz(chunks, count, languageCode) {
  const language = getLanguageMeta(languageCode);
  const source = chunks.filter(Boolean).slice(0, count);

  if (!source.length) {
    return [];
  }

  return source.map((chunk, index) => ({
    question: `${index + 1}. ${language.quizFallbackQuestion}`,
    answer: shortText(chunk, 400),
  }));
}

async function answerTopicQuestion({ topic, chunks, question, languageCode = "uz", teachingMode = "normal" }) {
  const language = getLanguageMeta(languageCode);
  const relevantChunks = selectRelevantChunks(question, chunks, config.topicContextChunkLimit);

  if (!hasOpenAi()) {
    return buildFallbackAnswer(question, relevantChunks, languageCode);
  }

  const context = relevantChunks.map((chunk, index) => `[${index + 1}] ${chunk}`).join("\n\n");

  return requestText({
    systemPrompt: [
      "Sen Ustoz AI ismli o'qituvchi botsan.",
      "Faqat tanlangan mavzu doirasida javob ber.",
      "Agar foydalanuvchi savoli mavzudan tashqarida bo'lsa, muloyim rad et va shu dars bo'yicha savol berishini ayt.",
      language.instruction,
      getTeachingModeInstruction(teachingMode, language),
      "Contextda bo'lmagan faktni o'zing to'qib yozma.",
      "MUHIM: O'z fikrlash jarayoningni ko'rsatma. Faqat yakuniy javobni yoz. 'User asks...', 'Need to...', 'Let me think...' kabi meta-izohlar yozma.",
    ].join(" "),
    userPrompt: [
      `Mavzu: ${topic.title}`,
      topic.description ? `Izoh: ${topic.description}` : "",
      "",
      "Dars contexti:",
      context || "Context yo'q",
      "",
      `Student savoli: ${question}`,
    ]
      .filter(Boolean)
      .join("\n"),
  });
}

async function generateQuiz({ topic, chunks, count, languageCode = "uz" }) {
  const language = getLanguageMeta(languageCode);
  if (!hasOpenAi()) {
    return buildFallbackQuiz(chunks, count, languageCode);
  }

  const context = chunks.slice(0, Math.max(count, config.topicContextChunkLimit)).join("\n\n");
  const responseText = await requestText({
    systemPrompt: [
      "Sen mavzu bo'yicha quiz yaratuvchi yordamchisan.",
      "Faqat JSON qaytar.",
      `Aniq ${count} ta ochiq savol tuz.`,
      'Format: [{"question":"...","answer":"..."}].',
      "Savollar faqat berilgan mavzu va context ichidan bo'lsin.",
      "Javoblar qisqa va tekshirishga qulay bo'lsin.",
      language.instruction,
    ].join(" "),
    userPrompt: [
      `Mavzu: ${topic.title}`,
      topic.description ? `Izoh: ${topic.description}` : "",
      "",
      "Context:",
      context || "Context yo'q",
    ]
      .filter(Boolean)
      .join("\n"),
  });

  const parsed = JSON.parse(extractJsonCandidate(responseText));

  return parsed
    .filter((item) => item?.question && item?.answer)
    .slice(0, count)
    .map((item) => ({
      question: String(item.question).trim(),
      answer: String(item.answer).trim(),
    }));
}

async function gradeQuizAnswer({ topicTitle, question, expectedAnswer, studentAnswer, languageCode = "uz" }) {
  const language = getLanguageMeta(languageCode);
  if (!hasOpenAi()) {
    const overlapScore = scoreAnswerOverlap(expectedAnswer, studentAnswer);
    return {
      correct: overlapScore >= 0.3,
      feedback: overlapScore >= 0.3 ? language.feedbackGood : language.feedbackBad,
    };
  }

  const responseText = await requestText({
    systemPrompt: [
      "Sen quiz javoblarini tekshiruvchi yordamchisan.",
      "Faqat JSON qaytar.",
      'Format: {"correct": true, "feedback": "..."}',
      "Baholashda mazmunni tekshir, faqat so'zma-so'z moslikni emas.",
      "Feedback bitta qisqa gap bo'lsin.",
      language.instruction,
    ].join(" "),
    userPrompt: [
      `Mavzu: ${topicTitle}`,
      `Savol: ${question}`,
      `Kutilgan javob: ${expectedAnswer}`,
      `Student javobi: ${studentAnswer}`,
    ].join("\n"),
    reasoningEffort: "medium",
  });

  let parsed;

  try {
    parsed = JSON.parse(extractJsonCandidate(responseText));
  } catch (error) {
    const overlapScore = scoreAnswerOverlap(expectedAnswer, studentAnswer);
    return {
      correct: overlapScore >= 0.3,
      feedback: overlapScore >= 0.3 ? language.feedbackGood : language.feedbackBad,
    };
  }

  return {
    correct: Boolean(parsed.correct),
    feedback: parsed.feedback ? String(parsed.feedback).trim() : "Tekshirildi.",
  };
}

async function generateQuizRecovery({ topic, chunks, question, expectedAnswer, languageCode = "uz" }) {
  const language = getLanguageMeta(languageCode);
  const relevantChunks = selectRelevantChunks(`${question} ${expectedAnswer}`, chunks, config.topicContextChunkLimit);

  if (!hasOpenAi()) {
    return [
      language.uncertainFeedback,
      `${language.correctAnswerLabel}: ${expectedAnswer}`,
      "",
      `${language.selfCheckTitle}:`,
      `1. ${question}`,
      `2. Bir gap bilan ayting: ${shortText(expectedAnswer, 120)}`,
    ].join("\n");
  }

  const context = relevantChunks.map((chunk, index) => `[${index + 1}] ${chunk}`).join("\n\n");

  return requestText({
    systemPrompt: [
      "Sen quizdagi qiynalgan studentga yordam beruvchi o'qituvchisan.",
      "To'g'ri javobni juda sodda qilib tushuntir.",
      "So'ng aynan shu tushuntirish ichidan aniq 2 ta yengil self-check savol ber.",
      "Natija plain text bo'lsin.",
      "Format yaqin bo'lsin: qisqa tushuntirish, bo'sh qatordan keyin 1. ... 2. ...",
      language.instruction,
      "Faqat berilgan mavzu contextidan foydalan.",
    ].join(" "),
    userPrompt: [
      `Mavzu: ${topic.title}`,
      topic.description ? `Izoh: ${topic.description}` : "",
      `Quiz savoli: ${question}`,
      `Kutilgan javob: ${expectedAnswer}`,
      "",
      "Context:",
      context || "Context yo'q",
    ]
      .filter(Boolean)
      .join("\n"),
  });
}

async function transcribeMedia({ fileBuffer, filename = "lesson.mp4", mimeType = "video/mp4", prompt = "" }) {
  if (!hasOpenAi()) {
    throw new Error("Transcription requires an AI API key");
  }

  const formData = new FormData();
  const blob = new Blob([fileBuffer], { type: mimeType });

  formData.append("file", blob, filename);
  formData.append("model", config.transcriptionModel);

  if (prompt) {
    formData.append("prompt", prompt);
  }

  const response = await fetch(`${config.openAiApiBase}/audio/transcriptions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${getApiKey()}`,
    },
    body: formData,
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    const message = data?.error?.message || response.statusText || "Transcription request failed";
    throw new Error(`Transcription request failed: ${message}`);
  }

  const transcript = String(data?.text || "").trim();

  if (!transcript) {
    throw new Error("Transcription returned empty text");
  }

  return transcript;
}

module.exports = {
  answerTopicQuestion,
  generateQuiz,
  generateQuizRecovery,
  getLanguageMeta,
  gradeQuizAnswer,
  hasOpenAi,
  transcribeMedia,
};
