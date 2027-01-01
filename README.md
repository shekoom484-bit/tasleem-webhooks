[![CI](https://github.com/shekoom484-bit/tasleem-webhooks/actions/workflows/ci.yml/badge.svg)](https://github.com/shekoom484-bit/tasleem-webhooks/actions/workflows/ci.yml)

# Tasleem — durable webhook delivery service (Node.js)

**English summary:** A webhook delivery service built with Express 5 and SQLite (`node:sqlite`). Events are published once and fanned out to every registered endpoint; a worker claims due deliveries atomically, signs each request with HMAC-SHA256, retries failures with exponential backoff and jitter, keeps ordering per endpoint, moves exhausted deliveries to a dead-letter queue, and can replay them. 10 tests run the real worker against a real HTTP receiver.

A live demo is not hosted: this is a server with a database and a background worker, so it needs a Node process. The screenshots are of the app running locally with seeded data, and setup takes about a minute.

---

## نظرة عامة

**تسليم** خدمة إرسال webhooks: نظامك بيعمل حدث، والخدمة مسؤولة توصله لكل الوجهات المسجلة، وتفضل تحاول لحد ما تنجح أو تعلن الفشل بوضوح.

المشكلة الحقيقية في أي webhook مش «ابعت POST»، لأن ده سطر واحد. المشكلة إن الطرف التاني بيسقط، والشبكة بتقطع، والعملية بتعمل restart في نص الإرسال. عشان كده الطابور هنا **دائم**: كل محاولة متسجلة، وكل تأخير محسوب، وكل فشل له نهاية معروفة.

- إرسال الحدث مرة واحدة يوزّعه على كل الوجهات النشطة في **transaction واحدة**.
- العامل بياخد الشغل بـ `UPDATE ... RETURNING`، فمحاولتين مش بياخدوا نفس الصف.
- الترتيب لكل وجهة محفوظ: التسليم التاني مبيتحاولش قبل ما الأول يخلص.
- الفشل بيتعاد بـ **backoff مضاعف مع jitter**، وبعد آخر محاولة بيروح **طابور الأموات**، ومنه ينفع تعيد المحاولة بضغطة.
- كل طلب متوقّع بـ HMAC، والوجهة تقدر تتأكد إن الطلب جاي منك وإنه متعدلش.

## Screenshots

![Dashboard](docs/screenshots/dashboard.png)

الهاتف: <img src="docs/screenshots/dashboard-phone.png" alt="Dashboard on a phone" width="300">

في الصورة: ٧ عمليات تسليم ناجحة، ٧ في الانتظار بإعادة محاولة، وواحدة في طابور الأموات بعد فشلين بـ `HTTP 503`.

## المكدس

- Node.js 22.5+ و Express 5
- SQLite عبر `node:sqlite` المدمجة، بدون native module
- عامل خلفي (worker) في نفس العملية، قابل للتشغيل منفصل
- واجهة عرض بسيطة HTML/CSS/JS، بدون build step
- اختبارات `node:test` بمستقبل HTTP حقيقي

## التشغيل

```bash
git clone https://github.com/shekoom484-bit/tasleem-webhooks.git
cd tasleem-webhooks

npm install
ALLOW_PRIVATE_ENDPOINTS=1 BASE_URL=http://127.0.0.1:3000 npm run seed
ALLOW_PRIVATE_ENDPOINTS=1 npm start     # http://localhost:3000
```

`ALLOW_PRIVATE_ENDPOINTS=1` مطلوب للعرض فقط، لأن الوجهات التجريبية بتشاور على مستقبل محلي جوه نفس السيرفر (`/demo/hook` و`/demo/fail`). في الاستخدام الحقيقي السيرفر بيرفض أي وجهة جوه الشبكة، وده مُختبَر.

```bash
npm test
```

## الواجهة البرمجية

| الطريقة | المسار | الوظيفة |
| --- | --- | --- |
| `POST` | `/api/endpoints` | تسجيل وجهة: `{name, url}` |
| `GET` | `/api/endpoints` | قائمة الوجهات |
| `POST` | `/api/events` | نشر حدث: `{type, data, idempotencyKey?, maxAttempts?}` |
| `GET` | `/api/deliveries?status=` | عمليات التسليم وحالتها |
| `GET` | `/api/deliveries/:id/attempts` | سجل كل محاولة لصف واحد |
| `POST` | `/api/deliveries/:id/replay` | إعادة صف من طابور الأموات للطابور |
| `GET` | `/api/stats` | أعداد لكل حالة |

كل طلب بيوصل للوجهة فيه:

```
X-Tasleem-Event: invoice.created
X-Tasleem-Delivery: 42
X-Tasleem-Timestamp: 1766862000
X-Tasleem-Signature: sha256=...
Idempotency-Key: <event id>
```

التوقيع = `HMAC-SHA256(secret, timestamp + "." + body)`. التوقيع على الطابع الزمني مع الجسم بيمنع إعادة إرسال نفس الطلب بعدين (replay attack) لو المستقبل بيرفض الطوابع القديمة.

## كيف يعمل الطابور

```
events ──fan-out──> deliveries (pending) ──claim──> delivering ──> delivered
                                              │
                                              └── فشل ──> pending (بعد backoff) ──> ... ──> dead
```

| القرار | السبب |
| --- | --- |
| الطابور في قاعدة البيانات، مش في الذاكرة | عملية restart كانت هتضيع كل شيء في الانتظار. الصفوف هنا هي الحقيقة. |
| `UPDATE ... RETURNING` للاستحواذ | قراءة ثم كتابة بتخلي عاملين ياخدوا نفس الصف. التحديث الذري بيمنع ده من غير أي lock في التطبيق. |
| `lease` للمحاولات المعلّقة | لو العملية ماتت وهي «قيد الإرسال»، الصف بيفضل معلّق للأبد. بعد ٦٠ ثانية بيتم استرجاعه. |
| حارس الترتيب لكل وجهة | الأحداث بتوصل بترتيبها. لو الأول فشل، التاني بيستنى بدل ما يسبقه ويخلق حالة غلط عند المستقبل. |
| backoff مضاعف مع jitter | المستقبل اللي وقع محتاج وقت، والـ jitter بيمنع كل الوجهات ترجع في نفس اللحظة. ٢ث، ٤، ٨… بحد أقصى ٥ دقايق. |
| `max_attempts` لكل صف | مش كل حدث يستاهل نفس عدد المحاولات، والحدث المهم ممكن ياخد محاولات أكتر. |
| `idempotency_key` فريد | لو العميل أعاد نشر نفس الحدث، مبيتعملش حدث تاني ولا تسليم تاني. |
| طابور أموات + replay | الفشل مش بيختفي في اللوج. بيقعد في مكان واضح، وحد يقدر يعيده بعد ما يصلح السبب. |
| منع الوجهات الداخلية | خدمة بتبعت POST لأي URL هي ثغرة SSRF لو سايبة الباب مفتوح. محدودية معروفة: مفيش فحص DNS rebinding، وده مذكور هنا صراحةً. |

## نموذج البيانات

```
endpoints(id, name, url, secret, active, created_at)
events(id, type, payload, idempotency_key UNIQUE, created_at)
deliveries(id, event_id, endpoint_id, status, attempts, max_attempts,
           next_attempt_at, claimed_at, delivered_at, last_status, last_error,
           created_at, updated_at)   UNIQUE (event_id, endpoint_id)
delivery_attempts(id, delivery_id, attempt_no, started_at, finished_at,
                  status_code, error, duration_ms)
```

## الاختبارات

```bash
npm test
```

١٠ اختبارات ناجحة، بتشغّل مستقبل HTTP حقيقي على بورت عشوائي:

- تسليم ناجح: الحالة `delivered`، والتوقيع محسوب صح، و`Idempotency-Key` هو معرّف الحدث.
- مستقبل بيرجع ٥٠٠: الصف يفضل `pending`، عدد المحاولات يزيد، والمحاولة الجاية في المستقبل — وبعدها بينجح فعلاً.
- الـ backoff بيكبر ويتقفل عند الحد الأقصى.
- بعد آخر محاولة الصف بيروح `dead`، وكل محاولة متسجلة.
- إعادة المحاولة من طابور الأموات بترجّع الصف للطابور وتنجح.
- نفس `idempotencyKey` بيعمل حدث واحد وتسليم واحد.
- الترتيب: الحدث التاني مبيتحاولش قبل ما الأول ينجح.
- صف عالق في `delivering` بيتم استرجاعه بعد انتهاء الـ lease.
- مستقبل بطيء بينتج خطأ timeout، مش تعليق.
- الوجهات الداخلية (`127.0.0.1`, `192.168.x`, `localhost`) بترفض.

## ما بُني بمساعدة الذكاء الاصطناعي، وما يجب أن تشرحه بنفسك

الذكاء الاصطناعي كتب معظم الكود الأولي: الـ schema، منطق الطابور، العامل، الواجهة، والاختبارات. ده مذكور صراحةً.

الأجزاء اللي لازم تشرحها بنفسك قبل أي مقابلة:

- ليه الاستحواذ على الصفوف بـ `UPDATE ... RETURNING` وليس قراءة ثم تحديث.
- إزاي حارس الترتيب (`NOT EXISTS` على صفوف أقدم) بيمنع تسليم حدث قبل اللي قبله.
- ليه في `lease`، وإيه اللي بيحصل للصف لو العملية ماتت في نص الإرسال.
- معنى «at-least-once» بالظبط هنا، وليه الـ `Idempotency-Key` هو اللي بيخلي المستقبل يتعامل مع التكرار.
- ليه التوقيع على `timestamp + "." + body` مش على الجسم لوحده.
- ليه `idempotency_key` فريد على مستوى الحدث مش على مستوى التسليم.
- حدود منع الـ SSRF في الكود ده (مفيش DNS rebinding check)، وإزاي تعالجها في الإنتاج.

البيانات التجريبية (الأسماء والأحداث) وهمية بالكامل.

## الترخيص

MIT — انظر [LICENSE](LICENSE).
