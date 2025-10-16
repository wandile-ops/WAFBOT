// index.js
require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const FormData = require('form-data');

const translations = require('./translations');
const userStates = require('./state');

const app = express();
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

/* ----------------------------
  Google Drive setup (service account)
   - Download JSON for service account and save to credentials/google-service-account.json
   - Share the target folder in Drive with the service account client_email
---------------------------- */
const KEYFILEPATH = process.env.GOOGLE_SERVICE_ACCOUNT_KEY || './credentials/google-service-account.json';
const SCOPES = ['https://www.googleapis.com/auth/drive'];
const auth = new google.auth.GoogleAuth({
  keyFile: KEYFILEPATH,
  scopes: SCOPES
});
const driveClient = google.drive({ version: 'v3', auth });

/* ----------------------------
  Helpers
---------------------------- */

function getTranslation(lang, key) {
  const t = translations[lang] || translations['en'];
  return t[key] || translations['en'][key] || key;
}

// Send reply via Meta Cloud API (WhatsApp)
async function sendWhatsAppMessage(toWaId, message) {
  // toWaId is the phone, e.g. 2771xxxxxxx or 'whatsapp:+2771...'
  // Meta uses phone number id and recipient phone number (without 'whatsapp:')
  const phone = toWaId.replace('whatsapp:', '');
  const url = `https://graph.facebook.com/v17.0/${process.env.META_PHONE_NUMBER_ID}/messages`;
  const body = {
    messaging_product: "whatsapp",
    to: phone,
    type: "text",
    text: { body: message }
  };

  await axios.post(url, body, {
    headers: { Authorization: `Bearer ${process.env.META_APP_TOKEN}` }
  });
}

// Download media from Meta and save locally; return path
async function downloadMediaAndSave(mediaUrl, mimeType) {
  // meta mediaUrl must be fetched with the app token
  const resp = await axios.get(mediaUrl, {
    responseType: 'arraybuffer',
    headers: { Authorization: `Bearer ${process.env.META_APP_TOKEN}` }
  });

  const ext = mimeType && mimeType.split('/')[1] ? `.${mimeType.split('/')[1]}` : '';
  const filename = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  const filepath = path.join(__dirname, 'tmp', filename);

  if (!fs.existsSync(path.join(__dirname, 'tmp'))) fs.mkdirSync(path.join(__dirname, 'tmp'));
  fs.writeFileSync(filepath, resp.data);
  return filepath;
}

// Upload file to Google Drive, return public link (shared)
async function uploadFileToDrive(filepath, filename, mimeType) {
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  const fileMetadata = {
    name: filename,
    parents: folderId ? [folderId] : []
  };

  const media = {
    mimeType: mimeType || 'application/octet-stream',
    body: fs.createReadStream(filepath)
  };

  const res = await driveClient.files.create({
    resource: fileMetadata,
    media: media,
    fields: 'id, name'
  });

  const fileId = res.data.id;

  // Make the file shareable (anyone with link can view)
  await driveClient.permissions.create({
    fileId,
    requestBody: { role: 'reader', type: 'anyone' }
  });

  const result = await driveClient.files.get({
    fileId,
    fields: 'webViewLink, webContentLink'
  });

  return result.data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`;
}

// Memberstack create member (server API)
async function createMemberstackMember(email, phone, extraMetadata = {}) {
  const url = 'https://api.memberstack.com/v1/members';
  const randomPassword = Math.random().toString(36).slice(-8);
  const payload = {
    email,
    phone,
    password: randomPassword,
    metadata: extraMetadata
  };

  const res = await axios.post(url, payload, {
    headers: {
      Authorization: `Bearer ${process.env.MEMBERSTACK_API_KEY}`,
      'Content-Type': 'application/json'
    }
  });
  return res.data;
}

// Validate SA phone roughly
function isValidSAPhone(phone) {
  // Accepts +27..., 0... plain digits; minimal validation
  const cleaned = phone.replace(/\s+/g, '');
  return /^(\+27|0)\d{9}$/.test(cleaned);
}

/* ----------------------------
  Webhook verification (Meta)
---------------------------- */
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode && token) {
    if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
      console.log('WEBHOOK_VERIFIED');
      return res.status(200).send(challenge);
    } else {
      return res.sendStatus(403);
    }
  }
  res.sendStatus(400);
});

/* ----------------------------
  Receive messages from Meta (WhatsApp)
  See WhatsApp Cloud API notifications payload
---------------------------- */
app.post('/webhook', async (req, res) => {
  try {
    const body = req.body;

    // quick ACK to Meta
    res.sendStatus(200);

    if (!body || !body.entry) return;

    // iterate entries/changes (simplified)
    for (const entry of body.entry) {
      if (!entry.changes) continue;
      for (const change of entry.changes) {
        const value = change.value;
        if (!value.messages) continue;

        for (const message of value.messages) {
          const from = message.from; // phone number (string)
          const waId = `whatsapp:${from}`;
          const text = message.text ? message.text.body : '';
          const hasMedia = message.type === 'image' || message.type === 'document' || message.type === 'video' || message.type === 'audio';

          // initialize user state if needed
          if (!userStates[waId]) {
            userStates[waId] = { step: 0, data: {}, updatedAt: Date.now() };
            // ask language selection
            await sendWhatsAppMessage(waId, translations['en'].chooseLanguage);
            continue;
          }

          const state = userStates[waId];
          const lang = state.data.language || 'en';
          const t = (key) => getTranslation(lang, key);

          // If user sends RESUME or RESTART
          const cleanedText = (text || '').trim().toUpperCase();
          if (cleanedText === 'RESTART') {
            userStates[waId] = { step: 0, data: {} };
            await sendWhatsAppMessage(waId, translations['en'].chooseLanguage);
            continue;
          } else if (cleanedText === 'RESUME') {
            await sendWhatsAppMessage(waId, t('askContinue'));
            continue;
          }

          // Language selection step
          if (state.step === 0) {
            // user should respond with a number
            const option = (text || '').trim();
            const map = {
              '1': 'en','2': 'zu','3': 'xh','4': 'af','5': 'st','6': 'tn','7': 'nso','8': 've','9': 'ts','10': 'ss','11': 'nr'
            };
            if (!map[option]) {
              await sendWhatsAppMessage(waId, translations['en'].invalidOption);
              continue;
            }
            state.data.language = map[option];
            state.step = 1;
            await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'welcome'));
            continue;
          }

          // If message contains media attachments
          if (hasMedia && message[message.type] && message[message.type].id) {
            // fetch media url from Meta
            try {
              const mediaId = message[message.type].id;
              const mediaMetaUrl = `https://graph.facebook.com/v17.0/${mediaId}`;
              const metaResp = await axios.get(mediaMetaUrl, {
                params: { fields: 'url' },
                headers: { Authorization: `Bearer ${process.env.META_APP_TOKEN}` }
              });
              const downloadUrl = metaResp.data.url;
              // fetch the content-type from headers via axios HEAD (or GET)
              const fileResp = await axios.get(downloadUrl, {
                responseType: 'arraybuffer',
                headers: { Authorization: `Bearer ${process.env.META_APP_TOKEN}` }
              });
              const mimeType = fileResp.headers['content-type'] || 'application/octet-stream';
              // save to tmp
              const ext = mimeType.split('/')[1] ? `.${mimeType.split('/')[1]}` : '';
              const filename = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`;
              const tmpPath = path.join(__dirname, 'tmp');
              if (!fs.existsSync(tmpPath)) fs.mkdirSync(tmpPath);
              const filepath = path.join(tmpPath, filename);
              fs.writeFileSync(filepath, fileResp.data);

              // upload to Drive
              const driveLink = await uploadFileToDrive(filepath, filename, mimeType);

              // save link to user's documents
              state.data.documents = state.data.documents || [];
              state.data.documents.push(driveLink);

              // clean up local file
              fs.unlinkSync(filepath);

              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'documentsPrompt') + `\nSaved: ${driveLink}`);

            } catch (err) {
              console.error('media handling err', err.message || err);
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'errorGeneric'));
            }
            continue;
          }

          // Normal text handling — progress through steps
          switch (state.step) {
            // SECTION 1
            case 1:
              state.data.fullName = text;
              state.step = 2;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'phonePrompt'));
              break;

            case 2:
              state.data.phone = text;
              // validate phone
              if (!isValidSAPhone(text)) {
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'phonePrompt') + "\n(Invalid format. Example: +27123456789 or 0712345678)");
                break;
              }
              state.step = 3;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'emailPrompt'));
              break;

            case 3:
              state.data.email = text;
              state.step = 4;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'dobPrompt'));
              break;

            case 4:
              state.data.dob = text;
              // basic age check
              try {
                const dob = new Date(text);
                const age = Math.floor((Date.now() - dob.getTime()) / (365.25 * 24 * 3600 * 1000));
                if (isNaN(age) || age < 18) {
                  await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'dobPrompt') + "\n(You must be 18+)");
                  break;
                }
              } catch (e) {}
              state.step = 5;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'idPrompt'));
              break;

            case 5:
              state.data.idNumber = text;
              state.step = 6;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'businessName'));
              break;

            case 6:
              state.data.businessName = text;
              state.step = 7;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'regNumber'));
              break;

            case 7:
              state.data.registrationNumber = text;
              state.step = 8;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'businessType'));
              break;

            case 8:
              state.data.businessType = text;
              state.step = 9;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'yearEstablished'));
              break;

            case 9:
              state.data.yearEstablished = text;
              state.step = 10;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'businessStage'));
              break;

            case 10:
              state.data.businessStage = text;
              state.step = 11;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'ownership'));
              break;

            case 11:
              state.data.ownership = text;
              state.step = 12;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'employees'));
              break;

            case 12:
              state.data.employees = text;
              state.step = 13;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'primarySector'));
              break;

            case 13:
              state.data.primarySector = text;
              state.step = 14;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'subsector'));
              break;

            case 14:
              state.data.subSector = text;
              state.step = 15;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'businessDescription'));
              break;

            // SECTION 4
            case 15:
              state.data.businessDescription = text;
              state.step = 16;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'targetMarket'));
              break;

            case 16:
              state.data.targetMarket = text;
              state.step = 17;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'uvp'));
              break;

            case 17:
              state.data.uvp = text;
              state.step = 18;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'competitors'));
              break;

            case 18:
              state.data.competitors = text;
              state.step = 19;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'marketingChannels'));
              break;

            // SECTION 5
            case 19:
              state.data.marketingChannels = text;
              state.step = 20;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'fundingType'));
              break;

            case 20:
              state.data.fundingType = text;
              state.step = 21;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'amountRequested'));
              break;

            case 21:
              state.data.amountRequested = text;
              state.step = 22;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'purposeFunding'));
              break;

            case 22:
              state.data.purposeFunding = text;
              state.step = 23;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'priorFunding'));
              break;

            case 23:
              state.data.priorFunding = text;
              if (text.toLowerCase().startsWith('y') || text.toLowerCase() === 'yes' || text.toLowerCase() === 'yebo') {
                state.step = 24;
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'priorFundingDetails'));
              } else {
                state.data.priorFundingDetails = 'N/A';
                state.step = 25;
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'annualRevenue'));
              }
              break;

            case 24:
              state.data.priorFundingDetails = text;
              state.step = 25;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'annualRevenue'));
              break;

            case 25:
              state.data.annualRevenue = text;
              state.step = 26;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'annualProfit'));
              break;

            case 26:
              state.data.annualProfit = text;
              state.step = 27;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'operationalLocations'));
              break;

            // SECTION 6
            case 27:
              state.data.operationalLocations = text;
              state.step = 28;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'suppliers'));
              break;

            case 28:
              state.data.suppliers = text;
              state.step = 29;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'jobCreation'));
              break;

            // SECTION 7
            case 29:
              state.data.jobCreation = text;
              state.step = 30;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'communityImpact'));
              break;

            case 30:
              state.data.communityImpact = text;
              state.step = 31;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'growthGoals'));
              break;

            case 31:
              state.data.growthGoals = text;
              state.step = 32;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'mentorship'));
              break;

            case 32:
              state.data.mentorship = text;
              if (text.toLowerCase().startsWith('y')) {
                state.step = 33;
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'mentorshipDetails'));
              } else {
                state.data.mentorshipDetails = 'N/A';
                state.step = 34;
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'documentsPrompt'));
              }
              break;

            case 33:
              state.data.mentorshipDetails = text;
              state.step = 34;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'documentsPrompt'));
              break;

            // SECTION 8: expecting links or user will send attachments (handled earlier)
            case 34:
              // If user typed links separated by commas, store them
              const possibleLinks = text.split(',').map(s => s.trim()).filter(Boolean);
              if (possibleLinks.length) {
                state.data.documents = state.data.documents || [];
                for (const l of possibleLinks) state.data.documents.push(l);
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'documentsPrompt') + "\nSaved links.");
              } else {
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'documentsPrompt'));
              }
              state.step = 35;
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'confirmDeclaration'));
              break;

            // SECTION 9: Declaration & submit
            case 35:
              if ((text || '').trim().toLowerCase() === 'yes' || (text || '').trim().toLowerCase() === 'y') {
                // Create Memberstack member and save metadata
                try {
                  const member = await createMemberstackMember(state.data.email, state.data.phone, {
                    language: state.data.language,
                    fullName: state.data.fullName,
                    businessName: state.data.businessName,
                    submittedAt: new Date().toISOString()
                  });

                  // We can also attach documents in metadata (list)
                  // Memberstack metadata expects JSON object
                  const docList = state.data.documents || [];
                  // Update member via Memberstack API if necessary (not always supported depending on plan)
                  // Skipping update in this code, but we include ID in reply.

                  await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'submitSuccess') + member.id);

                  // TODO: Save full form in your DB (file / Mongo / Postgres) for admin review
                  // For now we keep it in memory for debugging (not persistent)
                  // Optionally: write to a local file as backup:
                  const backupDir = path.join(__dirname, 'backups');
                  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir);
                  fs.writeFileSync(path.join(backupDir, `${member.id}.json`), JSON.stringify(state.data, null, 2));

                  // clean up state
                  delete userStates[waId];

                } catch (err) {
                  console.error('memberstack create err', err.response ? err.response.data : err.message || err);
                  await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'errorGeneric'));
                }
              } else {
                await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'agreeRequired'));
              }
              break;

            default:
              await sendWhatsAppMessage(waId, getTranslation(state.data.language, 'welcome'));
              break;
          } // end switch
        } // end for messages
      } // end for changes
    } // end for entries
  } catch (err) {
    console.error('webhook error', err.message || err);
  }
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot listening on port ${PORT}`));
