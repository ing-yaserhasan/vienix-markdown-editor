/**
 * ============================================================================
 * Vienix Shared AI Models Registry, Live Discovery, Popover Switcher & Groq Chat
 * ----------------------------------------------------------------------------
 * Pure stateless helper module shared by Main AI (#ai-chat-overlay) and
 * Standalone AI (#standalone-ai-overlay) without coupling their storage keys.
 * ============================================================================
 */
(function (global) {
  'use strict';

  var GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
  var GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
  var GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

  var COLOR_SYSTEM_RULE =
    'عند طلب تلوين النص أو النحو: طبّق التلوين فقط على الكلمات أو العبارات أو الجمل المستهدفة (الأجنبية أو محل الدراسة) وما يقابلها مباشرة من ترجمتها إن وُجدت، واترك نصوص الشرح والتمهيد والعناوين والتعليقات بلا تلوين تماماً؛ وإذا لم توجد ترجمة للنص الأجنبي فلوّن النص الأجنبي وحده فقط. مهم: لا تضع وسوم <span ...> أبداً داخل علامات الكود ` أو كتل ```html — إذا كانت الكلمة في النص محاطة بـ `كلمة` أزل علامات ` عند التلوين وضع <span ...>كلمة</span> مباشرة.';

  var COLOR_SCOPE_INSTRUCTIONS =
    'استخدم وسوم HTML اللونية التالية:\n' +
    '- الأفعال (Verbs): <span style="color:#ec4899;font-weight:600">الكلمة</span>\n' +
    '- الضمائر وأدوات التعريف والربط: <span style="color:#16a34a;font-weight:600">الكلمة</span>\n' +
    '- الأسماء والمصطلحات: <span style="color:#2563eb;font-weight:600">الكلمة</span>\n' +
    '- الصفات وحروف الجر والظروف والأرقام: <span style="color:#d97706;font-weight:600">الكلمة</span>\n\n' +
    'قواعد نطاق التلوين الصارمة (التزم بها حرفياً دون استثناء):\n' +
    '1. طبّق التلوين **فقط** على الكلمات أو العبارات أو الجمل المستهدفة/محل الدراسة (مثل النص الأجنبي المستخرج أو الأمثلة) **وما يقابلها مباشرة من ترجمتها إن وُجدت ترجمة لها**، وطابِق لون كل عنصر مع مقابله في الترجمة عند الإمكان.\n' +
    '2. **تحذير مهم**: إذا لم توجد ترجمة للنص الأجنبي، فحينها يكون التلوين **على النص الأجنبي وحده فقط**؛ لا تلوّن أي شرح عربي ولا تخترع ترجمة لمجرد تلوينها.\n' +
    '3. **ممنوع تماماً** تلوين جمل الشرح والتمهيد والوصف العام والعناوين التوضيحية والتسميات (مثل: «تعرض الصورة...»، «بطاقة تعليمية...»، «توضح معنى كلمة...»، «مع مثال توضيحي:»، «الألمانية:»، «العربية:»، «الترجمة:»، «الشرح:»، «ملاحظة:»، أو أي كلام يشرح القاعدة النحوية أو يصف الصورة) — اترك كل ذلك نصاً عادياً بلا أي وسم <span>.\n' +
    '4. **ممنوع تماماً** تغليف الرد داخل كتلة كود (```html أو ```markdown) أو وضع علامات الكود الخلفية ` (backticks) حول وسم <span> أو حول الكلمة الملونة! (إذا كانت الكلمة في النص الأصلي بين علامتَي ` مثل `wieder` أو `da` فأزل علامتَي ` واستبدلهما مباشرة بـ <span ...>wieder</span>)، ولا تضع علامات ** داخل وسم <span> أبداً (ضعها خارجه مثل **<span ...>كلمة</span>**).\n\n' +
    'مثال توضيحي سريع:\n' +
    '✅ الصحيح: * <span style="color:#d97706;font-weight:600">wieder</span>: حرف يفيد التكرار.\n' +
    '❌ الممنوع: `* `<span style="color:#d97706;font-weight:600">wieder</span>`:` (لا تضع ` حول <span ...>)، وممنوع تلوين كلمات الشرح مثل «تعرض» أو «حرف» أو «مثال توضيحي».';

  /**
   * Repairs LLM coloring replies so inline <span style="...color..."> tags never render
   * as literal escaped code when accidentally wrapped in Markdown backticks or code fences.
   */
  function cleanColorizedMarkdown(raw) {
    var s = String(raw || '').trim();
    if (!s) return s;

    // 1. Strip outer ```html / ```markdown wrapper around entire response
    var outer = s.match(/^```(?:html|markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
    if (outer) s = outer[1].trim();

    // 2. Strip mid-response ```html blocks when they hold color spans rather than tutorials
    s = s.replace(/```(?:html|markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```/gi, function (full, inner) {
      if (/<span\b[^>]*style\s*=\s*["'][^"']*color\s*:/i.test(inner) && !/<script|&lt;span|document\.|window\./i.test(inner)) {
        return inner.trim();
      }
      return full;
    });

    // 3. Process non-fenced text segments safely to unwrap inline backticks around colored <span> tags
    var parts = s.split(/(```[\s\S]*?```)/g);
    for (var i = 0; i < parts.length; i += 2) {
      var seg = parts[i];
      if (!seg) continue;

      // Unwrap `...` or ``...`` wrapping <span style="...color...">...</span>
      seg = seg.replace(/`{1,2}([^`\r\n]*<span\b[^>]*style\s*=\s*["'][^"']*color\s*:[^>]*>[^`\r\n]*<\/span>[^`\r\n]*)`{1,2}/gi, function (full, inner) {
        if (/&lt;span|<div|<script|document\./i.test(inner)) return full;
        return inner;
      });

      // Collapse stray newlines inside colored <span ...> opening tags so Markdown won't split them
      seg = seg.replace(/<span\b([^>]*style\s*=\s*["'][^"']*color\s*:[^"']*["'][^>]*)>/gi, function (_, attrs) {
        return '<span ' + attrs.replace(/\r?\n\s*/g, ' ').trim() + '>';
      });

      // Move symmetric bold markers outside <span> (**<span ...>word</span>**)
      seg = seg.replace(/(<span\b[^>]*style\s*=\s*["'][^"']*color\s*:[^>]*>)\s*\*\*([^<\n]+?)\*\*\s*(<\/span>)/gi, '**$1$2$3**');

      parts[i] = seg;
    }
    return parts.join('');
  }

  var GEMINI_FALLBACK_IDS = [
    'gemini-2.5-flash',
    'gemini-2.0-flash-lite',
    'gemini-2.0-flash',
    'gemini-1.5-flash',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite'
  ];

  var BUILTIN_MODELS = [
    // Google Gemini
    { id: 'gemini-2.5-flash', provider: 'gemini', label: 'Gemini 2.5 Flash', badge: 'الافتراضي', vision: true },
    { id: 'gemini-2.5-pro', provider: 'gemini', label: 'Gemini 2.5 Pro', badge: 'الأدق', vision: true },
    { id: 'gemini-2.5-flash-lite', provider: 'gemini', label: 'Gemini 2.5 Flash Lite', badge: 'خفيف', vision: true },
    { id: 'gemini-2.0-flash', provider: 'gemini', label: 'Gemini 2.0 Flash', badge: '', vision: true },
    { id: 'gemini-2.0-flash-lite', provider: 'gemini', label: 'Gemini 2.0 Flash Lite', badge: 'سريع', vision: true },
    { id: 'gemini-1.5-flash', provider: 'gemini', label: 'Gemini 1.5 Flash', badge: '', vision: true },
    { id: 'gemini-3.8-flash', provider: 'gemini', label: 'Gemini 3.8 Flash', badge: '', vision: true },
    { id: 'gemini-3.5-flash-lite', provider: 'gemini', label: 'Gemini 3.5 Flash Lite', badge: '', vision: true },
    // Groq active defaults (used only before live /openai/v1/models sync for user's key)
    { id: 'groq:openai/gpt-oss-20b', provider: 'groq', label: 'GPT-OSS 20B', badge: 'سريع', vision: false },
    { id: 'groq:openai/gpt-oss-120b', provider: 'groq', label: 'GPT-OSS 120B', badge: 'تحليل عميق', vision: false },
    { id: 'groq:qwen/qwen3.8-27b', provider: 'groq', label: 'Qwen 3.8 27B', badge: 'يدعم الصور', vision: true }
  ];

  // Friendly labels/badges applied to live-discovered models or legacy stored IDs
  var KNOWN_GROQ_META = {
    'openai/gpt-oss-20b': { label: 'GPT-OSS 20B', badge: 'سريع', vision: false },
    'openai/gpt-oss-120b': { label: 'GPT-OSS 120B', badge: 'تحليل عميق', vision: false },
    'qwen/qwen3.8-27b': { label: 'Qwen 3.8 27B', badge: 'يدعم الصور', vision: true },
    'qwen/qwen3.6-27b': { label: 'Qwen 3.6 27B', badge: 'متوازن', vision: false },
    'qwen/qwen3-32b': { label: 'Qwen 3 32B', badge: '', vision: false },
    'meta-models/muse-spark-open': { label: 'Muse Spark Open', badge: 'يدعم الصور', vision: true },
    'llama-3.3-70b-versatile': { label: 'Llama 3.3 70B Versatile', badge: '', vision: false },
    'llama-3.1-8b-instant': { label: 'Llama 3.1 8B Instant', badge: '', vision: false },
    'meta-llama/llama-4-scout-17b-16e-instruct': { label: 'Llama 4 Scout 17B', badge: 'يدعم الصور', vision: true },
    'meta-llama/llama-4-maverick-17b-128e-instruct': { label: 'Llama 4 Maverick 17B', badge: 'يدعم الصور', vision: true },
    'groq/compound': { label: 'Groq Compound', badge: '', vision: false }
  };

  function isGroqModel(modelId) {
    return typeof modelId === 'string' && modelId.indexOf('groq:') === 0;
  }

  function stripGroqPrefix(modelId) {
    var str = String(modelId || '').trim();
    return isGroqModel(str) ? str.slice(5) : str;
  }

  function getKeySignature(key) {
    var k = String(key || '').trim();
    if (!k) return '';
    return k.length + ':' + k.slice(-4);
  }

  function isGroqVisionModel(modelId) {
    var raw = stripGroqPrefix(modelId);
    if (KNOWN_GROQ_META[raw]) {
      return !!KNOWN_GROQ_META[raw].vision;
    }
    return /(?:vision|llama-4|scout|maverick|llava|pixtral|qwen.*vl|qwen3\.8|muse-spark)/i.test(raw);
  }

  function _prettifyRawModelName(rawId) {
    var s = String(rawId || '').replace(/^models\//i, '').replace(/^groq:/, '');
    if (s.indexOf('/') !== -1) {
      s = s.split('/').pop();
    }
    return s
      .split(/[-_]+/)
      .filter(Boolean)
      .map(function (tok) {
        if (/^(gpt|oss|ai|it|hd|pro|vl)$/i.test(tok)) return tok.toUpperCase();
        if (/^\d+(?:\.\d+)?[bmke]?$/i.test(tok)) return tok.toUpperCase();
        return tok.charAt(0).toUpperCase() + tok.slice(1);
      })
      .join(' ');
  }

  function loadDiscoveredCache(storageKey) {
    try {
      var raw = localStorage.getItem(storageKey);
      if (!raw) return { gemini: [], groq: [], groqSynced: false, groqKeySig: '', geminiSynced: false, updatedAt: 0 };
      var parsed = JSON.parse(raw);
      return {
        gemini: Array.isArray(parsed && parsed.gemini) ? parsed.gemini : [],
        groq: Array.isArray(parsed && parsed.groq) ? parsed.groq : [],
        groqSynced: !!(parsed && parsed.groqSynced),
        groqKeySig: String((parsed && parsed.groqKeySig) || ''),
        geminiSynced: !!(parsed && parsed.geminiSynced),
        updatedAt: Number((parsed && parsed.updatedAt) || 0)
      };
    } catch (_) {
      return { gemini: [], groq: [], groqSynced: false, groqKeySig: '', geminiSynced: false, updatedAt: 0 };
    }
  }

  function saveDiscoveredCache(storageKey, data) {
    try {
      localStorage.setItem(storageKey, JSON.stringify({
        gemini: Array.isArray(data && data.gemini) ? data.gemini : [],
        groq: Array.isArray(data && data.groq) ? data.groq : [],
        groqSynced: !!(data && data.groqSynced),
        groqKeySig: String((data && data.groqKeySig) || ''),
        geminiSynced: !!(data && data.geminiSynced),
        updatedAt: Date.now()
      }));
    } catch (_) {}
  }

  function isGroqCacheValidForKey(discovered, groqKey) {
    var sig = getKeySignature(groqKey);
    if (!sig || !discovered || !discovered.groqSynced) return false;
    return discovered.groqKeySig === sig;
  }

  function markGroqModelUnavailable(storageKey, rawOrPrefixedId) {
    if (!storageKey) return;
    var normId = isGroqModel(rawOrPrefixedId) ? rawOrPrefixedId : ('groq:' + stripGroqPrefix(rawOrPrefixedId));
    var cur = loadDiscoveredCache(storageKey);
    if (Array.isArray(cur.groq) && cur.groq.length > 0) {
      cur.groq = cur.groq.filter(function (m) {
        return m && m.id !== normId;
      });
      saveDiscoveredCache(storageKey, cur);
    }
  }

  function getCatalog(discovered) {
    var seen = Object.create(null);
    var out = [];

    function pushItem(item) {
      if (!item || !item.id || seen[item.id]) return;
      seen[item.id] = true;
      out.push(item);
    }

    // Gemini defaults + discovered Gemini models
    BUILTIN_MODELS.forEach(function (m) {
      if (m.provider === 'gemini') {
        pushItem(Object.assign({}, m));
      }
    });

    if (discovered && Array.isArray(discovered.gemini)) {
      discovered.gemini.forEach(function (m) {
        if (m && m.id) {
          pushItem({
            id: m.id,
            provider: 'gemini',
            label: m.label || _prettifyRawModelName(m.id),
            badge: m.badge || 'متاح',
            vision: m.vision !== false
          });
        }
      });
    }

    // Groq: once synced from user's account (/openai/v1/models), show ONLY actually accessible models!
    var hasSyncedGroq = !!(discovered && discovered.groqSynced && Array.isArray(discovered.groq));
    if (hasSyncedGroq) {
      discovered.groq.forEach(function (m) {
        if (m && m.id) {
          var normId = isGroqModel(m.id) ? m.id : ('groq:' + m.id);
          var rawId = stripGroqPrefix(normId);
          var meta = KNOWN_GROQ_META[rawId] || {};
          var vis = typeof m.vision === 'boolean' ? m.vision : (typeof meta.vision === 'boolean' ? meta.vision : isGroqVisionModel(normId));
          pushItem({
            id: normId,
            provider: 'groq',
            label: m.label || meta.label || _prettifyRawModelName(normId),
            badge: m.badge || meta.badge || (vis ? 'يدعم الصور' : ''),
            vision: vis
          });
        }
      });
    } else {
      BUILTIN_MODELS.forEach(function (m) {
        if (m.provider === 'groq') {
          pushItem(Object.assign({}, m));
        }
      });
      if (discovered && Array.isArray(discovered.groq)) {
        discovered.groq.forEach(function (m) {
          if (m && m.id) {
            var normId = isGroqModel(m.id) ? m.id : ('groq:' + m.id);
            pushItem({
              id: normId,
              provider: 'groq',
              label: m.label || _prettifyRawModelName(normId),
              badge: m.badge || (isGroqVisionModel(normId) ? 'يدعم الصور' : ''),
              vision: typeof m.vision === 'boolean' ? m.vision : isGroqVisionModel(normId)
            });
          }
        });
      }
    }

    return out;
  }

  function getDisplayName(modelId, discovered, opts) {
    opts = opts || {};
    var id = String(modelId || '').trim();
    if (!id) return 'Gemini 2.5 Flash';

    var catalog = getCatalog(discovered);
    var found = null;
    for (var i = 0; i < catalog.length; i++) {
      if (catalog[i].id === id) {
        found = catalog[i];
        break;
      }
    }

    if (found) {
      if (found.provider === 'groq' && !opts.noProviderSuffix && found.label.indexOf('Groq') === -1) {
        return found.label + ' (Groq)';
      }
      return found.label;
    }

    if (isGroqModel(id)) {
      var raw = stripGroqPrefix(id);
      var meta = KNOWN_GROQ_META[raw];
      var groqLabel = (meta && meta.label) ? meta.label : _prettifyRawModelName(id);
      return opts.noProviderSuffix ? groqLabel : (groqLabel + ' (Groq)');
    }
    return _prettifyRawModelName(id);
  }

  function populateSelectOptions(selectEl, currentModel, discovered) {
    if (!selectEl) return;
    var catalog = getCatalog(discovered);
    var geminiItems = catalog.filter(function (m) { return m.provider === 'gemini'; });
    var groqItems = catalog.filter(function (m) { return m.provider === 'groq'; });

    selectEl.innerHTML = '';

    var gGroup = document.createElement('optgroup');
    gGroup.label = '✨ نماذج Google Gemini';
    geminiItems.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.badge ? (m.label + ' (' + m.badge + ')') : m.label;
      gGroup.appendChild(opt);
    });
    selectEl.appendChild(gGroup);

    var qGroup = document.createElement('optgroup');
    qGroup.label = '⚡ نماذج Groq';
    groqItems.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = (m.badge ? (m.label + ' (' + m.badge + ')') : m.label) + ' — Groq';
      qGroup.appendChild(opt);
    });
    selectEl.appendChild(qGroup);

    if (currentModel && !catalog.some(function (m) { return m.id === currentModel; })) {
      var customOpt = document.createElement('option');
      customOpt.value = currentModel;
      customOpt.textContent = getDisplayName(currentModel, discovered);
      selectEl.appendChild(customOpt);
    }

    if (currentModel) {
      selectEl.value = currentModel;
    }
  }

  async function fetchAvailableGroqModels(groqKey) {
    var key = String(groqKey || '').trim();
    if (!key) return [];
    var res = await fetch(GROQ_MODELS_URL, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + key }
    });
    if (!res.ok) {
      throw new Error('تعذر جلب نماذج Groq (' + res.status + ')');
    }
    var data = await res.json();
    var list = Array.isArray(data && data.data) ? data.data : [];
    var nonChatRe = /(?:whisper|tts|orpheus|guard|safeguard|playai|embed)/i;
    var seen = Object.create(null);
    return list
      .filter(function (item) {
        return item && item.id && item.active !== false && !nonChatRe.test(String(item.id));
      })
      .sort(function (a, b) {
        return String(a.id).localeCompare(String(b.id));
      })
      .reduce(function (acc, item) {
        var rawId = String(item.id).trim();
        var normId = 'groq:' + rawId;
        if (seen[normId]) return acc;
        seen[normId] = true;
        var meta = KNOWN_GROQ_META[rawId] || {};
        var vis = typeof meta.vision === 'boolean' ? meta.vision : isGroqVisionModel(normId);
        acc.push({
          id: normId,
          provider: 'groq',
          label: meta.label || _prettifyRawModelName(normId),
          badge: meta.badge || (vis ? 'يدعم الصور' : ''),
          vision: vis
        });
        return acc;
      }, []);
  }

  async function fetchAvailableGeminiModels(geminiKey) {
    var key = String(geminiKey || '').trim();
    if (!key) return [];
    var res = await fetch(GEMINI_API_BASE + '/models?key=' + encodeURIComponent(key), {
      method: 'GET'
    });
    if (!res.ok) {
      throw new Error('تعذر جلب نماذج Gemini (' + res.status + ')');
    }
    var data = await res.json();
    var list = Array.isArray(data && data.models) ? data.models : [];
    var excludeRe = /(?:embedding|imagen|veo|tts|aqa|robotics|computer-use|image-generation|live|native-audio)/i;
    var seen = Object.create(null);
    return list
      .filter(function (item) {
        if (!item || !item.name) return false;
        var rawId = String(item.name).replace(/^models\//i, '');
        if (!/^gemini-/i.test(rawId) || excludeRe.test(rawId)) return false;
        var methods = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : [];
        return methods.indexOf('generateContent') !== -1;
      })
      .reduce(function (acc, item) {
        var rawId = String(item.name).replace(/^models\//i, '').trim();
        if (seen[rawId]) return acc;
        seen[rawId] = true;
        acc.push({
          id: rawId,
          provider: 'gemini',
          label: item.displayName || _prettifyRawModelName(rawId),
          badge: '',
          vision: true
        });
        return acc;
      }, []);
  }

  async function refreshDiscoveredModels(opts) {
    opts = opts || {};
    var cur = loadDiscoveredCache(opts.storageKey);
    var tasks = [];
    if (opts.geminiKey) {
      tasks.push(fetchAvailableGeminiModels(opts.geminiKey).then(function (list) {
        cur.gemini = list;
        cur.geminiSynced = true;
      }).catch(function () {}));
    }
    if (opts.groqKey) {
      tasks.push(fetchAvailableGroqModels(opts.groqKey).then(function (list) {
        cur.groq = list;
        cur.groqSynced = true;
        cur.groqKeySig = getKeySignature(opts.groqKey);
      }).catch(function () {}));
    }
    await Promise.all(tasks);
    saveDiscoveredCache(opts.storageKey, cur);
    return cur;
  }

  /**
   * Executes an OpenAI-compatible Groq Chat Completions request.
   * Accepts `messages` as string, Gemini contents array, or OpenAI messages array.
   */
  async function callGroqChat(opts) {
    opts = opts || {};
    var apiKey = String(opts.apiKey || '').trim();
    if (!apiKey) {
      throw new Error('يرجى إضافة مفتاح Groq API في الإعدادات أولاً');
    }

    var rawModel = stripGroqPrefix(opts.model || 'groq:openai/gpt-oss-20b') || 'openai/gpt-oss-20b';
    var visionSupported = isGroqVisionModel(rawModel);
    var openaiMessages = [];

    if (opts.systemPrompt && String(opts.systemPrompt).trim()) {
      openaiMessages.push({ role: 'system', content: String(opts.systemPrompt).trim() });
    }

    var rawInput = opts.messages;
    var hasAttachedImage = false;

    if (typeof rawInput === 'string') {
      var imageParts = Array.isArray(opts.imageParts) ? opts.imageParts : [];
      if (imageParts.length > 0) {
        hasAttachedImage = true;
        if (visionSupported) {
          var contentArr = [{ type: 'text', text: rawInput }];
          imageParts.forEach(function (imgPart) {
            if (imgPart && imgPart.base64) {
              contentArr.push({
                type: 'image_url',
                image_url: { url: 'data:' + (imgPart.mimeType || 'image/jpeg') + ';base64,' + imgPart.base64 }
              });
            }
          });
          openaiMessages.push({ role: 'user', content: contentArr });
        } else {
          if (opts.requireImageSupport) {
            throw new Error('نموذج Groq المحدد (' + rawModel + ') يدعم النصوص فقط. لتحليل الصور اختر Llama 4 Scout (Groq) أو أحد نماذج Gemini من أعلى النافذة.');
          }
          openaiMessages.push({ role: 'user', content: rawInput });
        }
      } else {
        openaiMessages.push({ role: 'user', content: rawInput });
      }
    } else if (Array.isArray(rawInput)) {
      rawInput.forEach(function (msg) {
        if (!msg) return;
        var role = msg.role === 'model' ? 'assistant' : (msg.role || 'user');
        if (Array.isArray(msg.parts)) {
          var textPieces = [];
          var msgImages = [];
          msg.parts.forEach(function (p) {
            if (!p) return;
            if (typeof p.text === 'string' && p.text) {
              textPieces.push(p.text);
            } else if (p.inline_data && p.inline_data.data && String(p.inline_data.mime_type || '').indexOf('image/') === 0) {
              hasAttachedImage = true;
              msgImages.push(p.inline_data);
            }
          });
          if (msgImages.length > 0) {
            if (!visionSupported && opts.requireImageSupport) {
              throw new Error('نموذج Groq المحدد (' + rawModel + ') يدعم النصوص فقط. لتحليل الصور اختر Llama 4 Scout (Groq) أو أحد نماذج Gemini من أعلى النافذة.');
            }
            if (visionSupported) {
              var partsArr = [];
              if (textPieces.length) partsArr.push({ type: 'text', text: textPieces.join('\n') });
              msgImages.forEach(function (inl) {
                partsArr.push({
                  type: 'image_url',
                  image_url: { url: 'data:' + (inl.mime_type || 'image/jpeg') + ';base64,' + inl.data }
                });
              });
              openaiMessages.push({ role: role, content: partsArr });
              return;
            }
          }
          openaiMessages.push({ role: role, content: textPieces.join('\n') || ' ' });
        } else {
          openaiMessages.push({ role: role, content: msg.content || ' ' });
        }
      });
    }

    if (!openaiMessages.length && hasAttachedImage) {
      throw new Error('نموذج Groq المحدد غير مناسب للرسالة الحالية.');
    }

    var body = {
      model: rawModel,
      temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.65,
      max_tokens: opts.maxTokens || 3000,
      messages: openaiMessages
    };

    var res;
    try {
      res = await fetch(GROQ_CHAT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        signal: opts.signal,
        body: JSON.stringify(body)
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('تم إلغاء الطلب');
      }
      throw err;
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error('مفتاح Groq API غير صالح أو مرفوض (' + res.status + ')');
    }
    if (res.status === 429) {
      throw new Error('تم تجاوز حد الطلبات المؤقت في Groq (429) — جرّب بعد لحظات أو بدّل النموذج');
    }
    if (!res.ok) {
      var errData = await res.json().catch(function () { return {}; });
      var errMsg = (errData.error && errData.error.message) || ('خطأ Groq HTTP ' + res.status);
      var isUnavailable = res.status === 404 || /does not exist|do not have access|decommissioned|not_found|model_not_found/i.test(errMsg);
      if (isUnavailable) {
        if (typeof opts.onModelUnavailable === 'function') {
          try { opts.onModelUnavailable(rawModel); } catch (_) {}
        }
        throw new Error(
          'النموذج «' + rawModel + '» غير متاح أو غير مفعّل في حسابك على Groq.\n' +
          'انقر على اسم النموذج بالأعلى واختر نموذجاً متاحاً لحسابك (مثل GPT-OSS 20B) أو اضغط «↻ تحديث النماذج».'
        );
      }
      throw new Error(errMsg);
    }

    var data = await res.json();
    var text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!text || !String(text).trim()) {
      throw new Error('استجابة فارغة من نموذج Groq');
    }
    return {
      text: String(text),
      modelUsed: 'groq:' + rawModel
    };
  }

  /**
   * Shared fallback text helper for Audio post-processing when Gemini isn't used.
   * Tries active production Groq models with automatic live-list discovery fallback.
   */
  async function callGroqTextWithFallback(opts) {
    opts = opts || {};
    var apiKey = String(opts.apiKey || '').trim();
    if (!apiKey) {
      throw new Error('يرجى إضافة مفتاح Groq API في الإعدادات أولاً');
    }
    var candidates = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
    var lastErr = null;
    for (var i = 0; i < candidates.length; i++) {
      try {
        var r = await callGroqChat({
          apiKey: apiKey,
          model: 'groq:' + candidates[i],
          systemPrompt: opts.systemPrompt || 'أنت مساعد ذكي تدعم Markdown بالكامل وترد بالعربية بدقة.',
          messages: opts.prompt,
          temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.4,
          maxTokens: opts.maxTokens || 4096,
          signal: opts.signal
        });
        return r.text;
      } catch (err) {
        if (err && err.message === 'تم إلغاء الطلب') throw err;
        lastErr = err;
        var msg = String((err && err.message) || '');
        if (/غير متاح أو غير مفعّل|does not exist|do not have access/i.test(msg)) {
          continue;
        }
        throw err;
      }
    }
    // Last attempt: query /models live and try the first accessible chat model
    try {
      var liveList = await fetchAvailableGroqModels(apiKey);
      for (var j = 0; j < liveList.length; j++) {
        var raw = stripGroqPrefix(liveList[j].id);
        if (candidates.indexOf(raw) !== -1) continue;
        try {
          var liveRes = await callGroqChat({
            apiKey: apiKey,
            model: liveList[j].id,
            systemPrompt: opts.systemPrompt || 'أنت مساعد ذكي تدعم Markdown بالكامل وترد بالعربية بدقة.',
            messages: opts.prompt,
            temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.4,
            maxTokens: opts.maxTokens || 4096,
            signal: opts.signal
          });
          return liveRes.text;
        } catch (err2) {
          if (err2 && err2.message === 'تم إلغاء الطلب') throw err2;
          lastErr = err2;
        }
      }
    } catch (_) {}
    throw lastErr || new Error('تعذر إتمام الطلب عبر نماذج Groq المتاحة');
  }

  // ───── Singleton Popover Switcher UI ─────
  var _activePopover = null;
  var _activeAnchor = null;
  var _cleanupListeners = null;

  function closeModelPopover() {
    if (_activePopover && _activePopover.parentNode) {
      _activePopover.parentNode.removeChild(_activePopover);
    }
    if (_activeAnchor) {
      _activeAnchor.setAttribute('aria-expanded', 'false');
      _activeAnchor.classList.remove('is-menu-open');
    }
    if (_cleanupListeners) {
      _cleanupListeners();
      _cleanupListeners = null;
    }
    _activePopover = null;
    _activeAnchor = null;
  }

  function _positionPopover(menuEl, triggerEl) {
    if (!menuEl || !triggerEl) return;
    var rect = triggerEl.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth || 360;
    var vh = window.innerHeight || document.documentElement.clientHeight || 640;
    var menuW = Math.min(310, vw - 16);
    menuEl.style.width = menuW + 'px';

    // Align right edge with trigger right edge in RTL, clamped cleanly inside viewport
    var left = rect.right - menuW;
    if (left < 8) left = Math.max(8, Math.min(rect.left, vw - menuW - 8));
    if (left + menuW > vw - 8) left = vw - menuW - 8;

    var spaceBelow = vh - rect.bottom - 12;
    var spaceAbove = rect.top - 12;
    var top;
    var maxH;
    if (spaceBelow >= 240 || spaceBelow >= spaceAbove) {
      top = rect.bottom + 6;
      maxH = Math.max(180, Math.min(540, spaceBelow));
    } else {
      maxH = Math.max(180, Math.min(540, spaceAbove));
      top = Math.max(8, rect.top - maxH - 6);
    }

    menuEl.style.left = Math.round(left) + 'px';
    menuEl.style.top = Math.round(top) + 'px';
    menuEl.style.maxHeight = Math.round(maxH) + 'px';
  }

  function openModelPopover(cfg) {
    cfg = cfg || {};
    var triggerEl = cfg.triggerEl;
    if (!triggerEl) return;

    // Toggle closed if clicking same active trigger again
    if (_activePopover && _activeAnchor === triggerEl) {
      closeModelPopover();
      return;
    }
    closeModelPopover();

    var hostEl = cfg.hostOverlayEl || document.body;
    var menuEl = document.createElement('div');
    menuEl.className = 'vx-ai-model-menu';
    menuEl.setAttribute('role', 'listbox');
    menuEl.setAttribute('dir', 'rtl');
    menuEl.addEventListener('click', function (ev) {
      ev.stopPropagation();
    });

    var isSyncingGroq = false;

    function buildContent(discoveredObj) {
      menuEl.innerHTML = '';

      // Top bar with title and optional live model refresh
      var topBar = document.createElement('div');
      topBar.className = 'vx-ai-model-menu-hdr';
      var titleSpan = document.createElement('span');
      titleSpan.className = 'vx-ai-model-menu-title';
      titleSpan.textContent = 'تبديل نموذج الذكاء الاصطناعي';
      topBar.appendChild(titleSpan);

      if (typeof cfg.onRefresh === 'function' && (cfg.hasGeminiKey || cfg.hasGroqKey)) {
        var refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'vx-ai-model-refresh-btn';
        refreshBtn.textContent = isSyncingGroq ? '⏳ جاري الجلب...' : '↻ تحديث النماذج';
        refreshBtn.disabled = isSyncingGroq;
        refreshBtn.title = 'جلب أحدث النماذج المتوفرة في حسابك من Gemini و Groq';
        refreshBtn.addEventListener('click', function () {
          refreshBtn.disabled = true;
          refreshBtn.textContent = '⏳ جاري الجلب...';
          cfg.onRefresh(function (nextDiscovered) {
            if (_activePopover === menuEl) {
              buildContent(nextDiscovered);
              _positionPopover(menuEl, triggerEl);
            }
          }, function () {
            if (_activePopover === menuEl && refreshBtn.parentNode) {
              refreshBtn.disabled = false;
              refreshBtn.textContent = '↻ تحديث النماذج';
            }
          });
        });
        topBar.appendChild(refreshBtn);
      }
      menuEl.appendChild(topBar);

      var listWrap = document.createElement('div');
      listWrap.className = 'vx-ai-model-menu-list';

      var catalog = getCatalog(discoveredObj);
      var current = String(cfg.currentModel || '').trim();
      var groqCount = catalog.filter(function (m) { return m.provider === 'groq'; }).length;
      var sections = [
        {
          provider: 'gemini',
          title: '✨ نماذج Google Gemini',
          hasKey: !!cfg.hasGeminiKey,
          readyLabel: 'مفعل ✓',
          missingLabel: 'أضف مفتاح Gemini ↗',
          onMissingClick: cfg.onOpenGeminiSettings
        },
        {
          provider: 'groq',
          title: '⚡ نماذج Groq (سريعة)',
          hasKey: !!cfg.hasGroqKey,
          readyLabel: isSyncingGroq
            ? 'جاري فحص المتاح...'
            : ((discoveredObj && discoveredObj.groqSynced) ? ('متاح لحسابك (' + groqCount + ') ✓') : 'مفعل ✓'),
          missingLabel: 'أضف مفتاح Groq ↗',
          onMissingClick: cfg.onOpenGroqSettings
        }
      ];

      sections.forEach(function (sec) {
        var groupHdr = document.createElement('div');
        groupHdr.className = 'vx-ai-model-group';

        var gTitle = document.createElement('span');
        gTitle.textContent = sec.title;
        groupHdr.appendChild(gTitle);

        if (sec.hasKey) {
          var okChip = document.createElement('span');
          okChip.className = 'vx-ai-key-status is-ready';
          okChip.textContent = sec.readyLabel || 'مفعل ✓';
          groupHdr.appendChild(okChip);
        } else if (typeof sec.onMissingClick === 'function') {
          var addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'vx-ai-key-status is-missing';
          addBtn.textContent = sec.missingLabel;
          addBtn.addEventListener('click', function () {
            closeModelPopover();
            sec.onMissingClick();
          });
          groupHdr.appendChild(addBtn);
        }

        listWrap.appendChild(groupHdr);

        var items = catalog.filter(function (m) { return m.provider === sec.provider; });
        items.forEach(function (item) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'vx-ai-model-item' + (item.id === current ? ' is-selected' : '');
          btn.setAttribute('role', 'option');
          btn.setAttribute('aria-selected', item.id === current ? 'true' : 'false');
          btn.setAttribute('data-model-id', item.id);

          var mainCol = document.createElement('span');
          mainCol.className = 'vx-ai-model-item-main';

          var nameEl = document.createElement('span');
          nameEl.className = 'vx-ai-model-item-name';
          nameEl.setAttribute('dir', 'ltr');
          nameEl.textContent = item.label;
          mainCol.appendChild(nameEl);

          if (item.badge) {
            var badgeEl = document.createElement('span');
            badgeEl.className = 'vx-ai-model-item-badge' + (item.vision ? ' is-vision' : '');
            badgeEl.textContent = item.badge;
            mainCol.appendChild(badgeEl);
          }

          btn.appendChild(mainCol);

          var checkEl = document.createElement('span');
          checkEl.className = 'vx-ai-model-item-check';
          checkEl.textContent = item.id === current ? '✓' : '';
          btn.appendChild(checkEl);

          btn.addEventListener('click', function () {
            closeModelPopover();
            if (typeof cfg.onSelect === 'function') {
              cfg.onSelect(item.id, item);
            }
          });

          listWrap.appendChild(btn);
        });
      });

      // Inform user if currently saved model is a Groq model unavailable on synced account (without listing it as selectable)
      if (current && !catalog.some(function (m) { return m.id === current; })) {
        if (discoveredObj && discoveredObj.groqSynced && isGroqModel(current)) {
          var warnBanner = document.createElement('div');
          warnBanner.className = 'vx-ai-model-unavailable-note';
          warnBanner.textContent = '⚠️ النموذج الحالي (' + getDisplayName(current, discoveredObj, { noProviderSuffix: true }) + ') غير متاح لحسابك — اختر نموذجاً متوفراً:';
          listWrap.insertBefore(warnBanner, listWrap.firstChild);
        } else {
          var extraBtn = document.createElement('button');
          extraBtn.type = 'button';
          extraBtn.className = 'vx-ai-model-item is-selected';
          extraBtn.setAttribute('role', 'option');
          extraBtn.setAttribute('aria-selected', 'true');
          extraBtn.setAttribute('data-model-id', current);
          var exMain = document.createElement('span');
          exMain.className = 'vx-ai-model-item-main';
          var exName = document.createElement('span');
          exName.className = 'vx-ai-model-item-name';
          exName.textContent = getDisplayName(current, discoveredObj);
          exMain.appendChild(exName);
          extraBtn.appendChild(exMain);
          var exChk = document.createElement('span');
          exChk.className = 'vx-ai-model-item-check';
          exChk.textContent = '✓';
          extraBtn.appendChild(exChk);
          extraBtn.addEventListener('click', function () {
            closeModelPopover();
          });
          listWrap.appendChild(extraBtn);
        }
      }

      if (typeof cfg.footerActionLabel === 'string' && typeof cfg.onFooterAction === 'function') {
        var foot = document.createElement('div');
        foot.className = 'vx-ai-model-menu-foot';
        var footBtn = document.createElement('button');
        footBtn.type = 'button';
        footBtn.className = 'vx-ai-model-foot-btn';
        footBtn.textContent = cfg.footerActionLabel;
        footBtn.addEventListener('click', function () {
          closeModelPopover();
          cfg.onFooterAction();
        });
        foot.appendChild(footBtn);
        menuEl.appendChild(listWrap);
        menuEl.appendChild(foot);
      } else {
        menuEl.appendChild(listWrap);
      }
    }

    var shouldAutoSyncGroq = !!(cfg.hasGroqKey && typeof cfg.onAutoSyncGroq === 'function' && !cfg.isGroqSyncedForKey);
    if (shouldAutoSyncGroq) {
      isSyncingGroq = true;
    }

    buildContent(cfg.discovered || { gemini: [], groq: [] });
    hostEl.appendChild(menuEl);
    _activePopover = menuEl;
    _activeAnchor = triggerEl;
    triggerEl.setAttribute('aria-expanded', 'true');
    triggerEl.classList.add('is-menu-open');
    _positionPopover(menuEl, triggerEl);

    if (shouldAutoSyncGroq) {
      cfg.onAutoSyncGroq(function (nextDiscovered) {
        isSyncingGroq = false;
        if (_activePopover === menuEl) {
          buildContent(nextDiscovered);
          _positionPopover(menuEl, triggerEl);
        }
      }, function () {
        isSyncingGroq = false;
        if (_activePopover === menuEl) {
          buildContent(cfg.discovered || { gemini: [], groq: [] });
          _positionPopover(menuEl, triggerEl);
        }
      });
    }

    var onDocClick = function (ev) {
      if (_activePopover && !_activePopover.contains(ev.target) && ev.target !== triggerEl && !triggerEl.contains(ev.target)) {
        closeModelPopover();
      }
    };
    var onKeyDown = function (ev) {
      if (ev.key === 'Escape') {
        closeModelPopover();
      }
    };
    var onResize = function () {
      if (_activePopover && _activeAnchor) {
        _positionPopover(_activePopover, _activeAnchor);
      }
    };

    setTimeout(function () {
      document.addEventListener('click', onDocClick, true);
      document.addEventListener('keydown', onKeyDown);
      window.addEventListener('resize', onResize);
    }, 0);

    _cleanupListeners = function () {
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
  }

  global.VienixAiModels = {
    GEMINI_API_BASE: GEMINI_API_BASE,
    GROQ_CHAT_URL: GROQ_CHAT_URL,
    GROQ_MODELS_URL: GROQ_MODELS_URL,
    GEMINI_FALLBACK_IDS: GEMINI_FALLBACK_IDS,
    BUILTIN_MODELS: BUILTIN_MODELS,
    COLOR_SYSTEM_RULE: COLOR_SYSTEM_RULE,
    COLOR_SCOPE_INSTRUCTIONS: COLOR_SCOPE_INSTRUCTIONS,
    cleanColorizedMarkdown: cleanColorizedMarkdown,
    isGroqModel: isGroqModel,
    stripGroqPrefix: stripGroqPrefix,
    isGroqVisionModel: isGroqVisionModel,
    getKeySignature: getKeySignature,
    isGroqCacheValidForKey: isGroqCacheValidForKey,
    markGroqModelUnavailable: markGroqModelUnavailable,
    loadDiscoveredCache: loadDiscoveredCache,
    saveDiscoveredCache: saveDiscoveredCache,
    getCatalog: getCatalog,
    getDisplayName: getDisplayName,
    populateSelectOptions: populateSelectOptions,
    fetchAvailableGroqModels: fetchAvailableGroqModels,
    fetchAvailableGeminiModels: fetchAvailableGeminiModels,
    refreshDiscoveredModels: refreshDiscoveredModels,
    callGroqChat: callGroqChat,
    callGroqTextWithFallback: callGroqTextWithFallback,
    openModelPopover: openModelPopover,
    closeModelPopover: closeModelPopover
  };
})(window);
