const express = require('express');
const axios = require('axios');
const admin = require('firebase-admin');
const app = express();

app.use(express.json());

// ۱. مقداردهی اولیه فایربیس
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: process.env.FIREBASE_DATABASE_URL
    });
}

const db = admin.apps.length ? admin.database() : null;

const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "iqbal_secret_123";
const ACCESS_TOKEN = process.env.ACCESS_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || "1307915302396972";

// ۲. تابع دریافت لیست کلیدهای فعال و مرتب‌شده از فایربیس
async function getActiveKeysFromFirebase() {
    if (!db) return [];

    try {
        const snapshot = await db.ref('api_configuration/keys').once('value');
        const keysData = snapshot.val();

        if (!keysData) return [];

        // تبدیل به آرایه و فیلتر کلیدهای فعال (status === 'active')
        const activeKeys = Object.keys(keysData)
            .map(id => ({ id, ...keysData[id] }))
            .filter(k => k.status === 'active');

        // مرتب‌سازی بر اساس کمترین میزان استفاده (usage_count)
        activeKeys.sort((a, b) => (a.usage_count || 0) - (b.usage_count || 0));

        return activeKeys;
    } catch (error) {
        console.error("خطا در خواندن کلیدها از فایربیس:", error.message);
        return [];
    }
}

// ۳. تابع ارسال درخواست به Groq با قابلیت سوئیچ خودکار روی کلید بعدی در صورت خطای ۴۲۹
async function callGroqWithFallback(messagesList) {
    let activeKeys = await getActiveKeysFromFirebase();

    if (activeKeys.length === 0) {
        throw new Error("هیچ کلید فعالی در فایربیس یافت نشد!");
    }

    // امتحان کردن کلیدها یک به یک در صورت بروز خطا
    for (const keyObj of activeKeys) {
        try {
            console.log(`در حال تلاش با کلید: ${keyObj.id}`);

            const response = await axios.post(
                'https://api.groq.com/openai/v1/chat/completions',
                {
                    model: "llama-3.3-70b-versatile",
                    messages: messagesList
                },
                {
                    headers: {
                        'Authorization': `Bearer ${keyObj.key}`,
                        'Content-Type': 'application/json'
                    },
                    timeout: 10000 // تایم‌اوت ۱۰ ثانیه‌ای
                }
            );

            // اگر درخواست موفق بود، میزان استفاده از این کلید را در فایربیس یک واحد اضافه می‌کنیم
            if (db && keyObj.id) {
                db.ref(`api_configuration/keys/${keyObj.id}/usage_count`)
                  .set((keyObj.usage_count || 0) + 1);
            }

            return response.data.choices[0].message.content; // بازگرداندن پاسخ موفق

        } catch (error) {
            const status = error.response ? error.response.status : null;
            console.warn(`کلید ${keyObj.id} با خطای ${status || error.message} مواجه شد. رفتن به کلید بعدی...`);

            // اگر خطا ۴۲۹ (تکمیل سهمیه) یا ۴۰۱ (نامعتبر) بود، می‌توانید وضعیت کلید را در فایربیس غیرفعال کنید (اختیاری)
            if (status === 429 && db && keyObj.id) {
                console.log(`کلید ${keyObj.id} محدود شد (Error 429).`);
            }
            // ادامه حلقه برای امتحان کردن کلید بعدی
        }
    }

    throw new Error("تمام کلیدهای موجود با خطا مواجه شدند یا محدود شده‌اند.");
}

// ۴. دریافت اطلاعات سازنده از فایربیس
async function getSystemPromptFromFirebase() {
    let defaultPrompt = "شما هوش مصنوعی اقبال هستید که توسط نصیر احمد اقبال طراحی شده است.";
    if (!db) return defaultPrompt;

    try {
        const snapshot = await db.ref('developer_config').once('value');
        const devInfo = snapshot.val();

        if (devInfo) {
            let prompt = `شما هوش مصنوعی اقبال هستید که توسط نصیر احمد اقبال ساخته شده‌اید.\n`;
            prompt += `اطلاعات سازنده و خانواده طبق فایربیس به شرح زیر است:\n`;
            prompt += JSON.stringify(devInfo, null, 2);
            prompt += `\nلطفاً در پاسخگویی به کاربران صمیمی، محترمانه و دقیق رفتار کنید.`;
            return prompt;
        }
    } catch (error) {
        console.error("خطا در خواندن developer_config:", error.message);
    }
    return defaultPrompt;
}

// ۵. تایید Webhook واتساپ
app.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode && token === VERIFY_TOKEN) {
        res.status(200).send(challenge);
    } else {
        res.sendStatus(403);
    }
});

// ۶. دریافت و پردازش پیام‌های متنی و صوتی
app.post('/webhook', async (req, res) => {
    const body = req.body;

    if (body.object === 'whatsapp_business_account') {
        const entry = body.entry?.[0];
        const changes = entry?.changes?.[0];
        const message = changes?.value?.messages?.[0];

        if (message) {
            const from = message.from;
            let userMsg = "";

            const systemPrompt = await getSystemPromptFromFirebase();

            // پردازش پیام متنی
            if (message.type === 'text') {
                userMsg = message.text.body;
            } 
            // پردازش پیام صوتی (ویس)
            else if (message.type === 'audio') {
                try {
                    const audioId = message.audio.id;
                    const mediaRes = await axios.get(`https://graph.facebook.com/v22.0/${audioId}`, {
                        headers: { 'Authorization': `Bearer ${ACCESS_TOKEN}` }
                    });

                    const audioBuffer = await axios.get(mediaRes.data.url, {
                        headers: { 'Authorization': `Bearer ${ACCESS_TOKEN}` },
                        responseType: 'arraybuffer'
                    });

                    // برای تبدیل ویس هم از کلیدهای پشتیبان استفاده می‌کنیم
                    const activeKeys = await getActiveKeysFromFirebase();
                    if (activeKeys.length > 0) {
                        const FormData = require('form-data');
                        const form = new FormData();
                        form.append('file', Buffer.from(audioBuffer.data), { filename: 'audio.ogg' });
                        form.append('model', 'whisper-large-v3-turbo');

                        const whisperRes = await axios.post('https://api.groq.com/openai/v1/audio/transcriptions', form, {
                            headers: {
                                ...form.getHeaders(),
                                'Authorization': `Bearer ${activeKeys[0].key}`
                            }
                        });
                        userMsg = whisperRes.data.text;
                    }
                } catch (err) {
                    console.error("خطا در پردازش پیام صوتی:", err.message);
                    userMsg = "متاسفانه پیام صوتی شما پردازش نشد.";
                }
            }

            // ارسال پیام به Groq با مکانیزم Fallback / Retry
            if (userMsg) {
                try {
                    const messagesList = [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: userMsg }
                    ];

                    // فراخوانی تابع هوشمند سوئیچ کلیدها
                    const aiReply = await callGroqWithFallback(messagesList);

                    // ارسال پاسخ به واتساپ
                    await axios.post(
                        `https://graph.facebook.com/v22.0/${PHONE_NUMBER_ID}/messages`,
                        {
                            messaging_product: "whatsapp",
                            to: from,
                            text: { body: aiReply }
                        },
                        {
                            headers: {
                                'Authorization': `Bearer ${ACCESS_TOKEN}`,
                                'Content-Type': 'application/json'
                            }
                        }
                    );
                } catch (err) {
                    console.error("خطا در پاسخ‌دهی نهایی:", err.message);
                }
            }
        }
        res.sendStatus(200);
    } else {
        res.sendStatus(404);
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`سرور فعال شد روی پورت ${PORT}`));
                         
