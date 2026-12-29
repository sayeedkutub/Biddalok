import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Lock, MessageSquare, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useAuthStore } from '../../store/useAuthStore';
import { hasRolePermission } from '../../security/permissions';
import { toast } from '../../utils/toast';
import {
  createDefaultSmsGatewayConfig,
  loadSmsGatewayConfig,
  maskSmsGatewaySecret,
  processMessageQueue,
  saveSmsGatewayConfig,
  validateSmsGatewayConfig,
} from '../../services/messagingAdapter';
import {
  SmsGatewayAuthMode,
  SmsGatewayConfig,
  SmsGatewayMethod,
  SmsGatewayPostFormat,
} from '../../types';

export const SmsGatewaySettingsPanel: React.FC = () => {
  const { language } = useAppStore();
  const { activeRole, currentUser } = useAuthStore();
  const isBn = language === 'bn';

  const canManage = hasRolePermission(activeRole, 'institution:edit_settings', currentUser?.allowedModules);

  const [config, setConfig] = useState<SmsGatewayConfig>(() => createDefaultSmsGatewayConfig());
  const [savedConfig, setSavedConfig] = useState<SmsGatewayConfig | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [processingQueue, setProcessingQueue] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    let mounted = true;
    if (!canManage) {
      setLoading(false);
      return () => {
        mounted = false;
      };
    }
    loadSmsGatewayConfig()
      .then((stored) => {
        if (!mounted) return;
        if (stored) {
          setConfig(stored);
          setSavedConfig(stored);
        }
        setLoading(false);
      })
      .catch(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [canManage]);

  if (!canManage) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 flex items-start gap-3">
        <Lock className="w-5 h-5 text-slate-400 shrink-0 mt-0.5" />
        <div className="text-xs text-slate-600 space-y-1">
          <p className="font-bold text-slate-700">
            {isBn ? 'এসএমএস গেটওয়ে সেটিংস — প্রবেশাধিকার নেই' : 'SMS Gateway Settings — Access Denied'}
          </p>
          <p>
            {isBn
              ? 'এই সেটিংস পরিবর্তনের জন্য প্রশাসকের অনুমতি (institution:edit_settings) প্রয়োজন।'
              : 'Administrator permission (institution:edit_settings) is required to view or change SMS gateway settings.'}
          </p>
        </div>
      </div>
    );
  }

  const updateField = <K extends keyof SmsGatewayConfig>(key: K, value: SmsGatewayConfig[K]) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
  };

  const liveActive = Boolean(savedConfig?.enabled);
  const hasSavedApiKey = Boolean(savedConfig?.apiKey);
  const hasUnsavedToggle = config.enabled !== Boolean(savedConfig?.enabled);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) return;

    const effectiveApiKey = apiKeyInput.trim() || savedConfig?.apiKey || '';
    const candidate: SmsGatewayConfig = { ...config, apiKey: effectiveApiKey };
    const validation = validateSmsGatewayConfig(candidate);
    if (!validation.valid) {
      setErrors(validation.errors);
      toast.error(
        isBn
          ? 'এসএমএস গেটওয়ে সেটিংসে ত্রুটি রয়েছে। নিচের তালিকা দেখুন।'
          : 'SMS gateway configuration has validation errors. See details below.'
      );
      return;
    }

    setSaving(true);
    setErrors([]);
    try {
      const saved = await saveSmsGatewayConfig(candidate);
      setConfig(saved);
      setSavedConfig(saved);
      setApiKeyInput('');
      toast.success(
        saved.enabled
          ? isBn
            ? 'লাইভ এসএমএস গেটওয়ে সেটিংস সংরক্ষিত হয়েছে।'
            : 'Live SMS gateway settings saved.'
          : isBn
            ? 'এসএমএস সেটিংস সংরক্ষিত হয়েছে (সিমুলেটেড/অফলাইন মোড)।'
            : 'SMS settings saved (simulated/offline mode).'
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : isBn ? 'সংরক্ষণ ব্যর্থ হয়েছে।' : 'Failed to save settings.';
      setErrors([message]);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const handleProcessQueue = async () => {
    setProcessingQueue(true);
    try {
      const result = await processMessageQueue();
      toast.success(
        isBn
          ? `মেসেজ কিউ প্রক্রিয়াকরণ: ${result.accepted} গৃহীত, ${result.retried} পুনঃপ্রচেষ্টা, ${result.failed} ব্যর্থ, ${result.skipped} অপেক্ষমাণ।`
          : `Queue processed: ${result.accepted} accepted, ${result.retried} retried, ${result.failed} failed, ${result.skipped} skipped.`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : isBn ? 'কিউ প্রক্রিয়াকরণ ব্যর্থ হয়েছে।' : 'Failed to process SMS queue.';
      toast.error(message);
    } finally {
      setProcessingQueue(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-teal-50 text-teal-600 border border-teal-100 flex items-center justify-center shrink-0">
            <MessageSquare className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-bold text-slate-800">
              {isBn ? 'প্রাতিষ্ঠানিক এসএমএস গেটওয়ে (ঐচ্ছিক)' : 'Institutional SMS Gateway (Optional)'}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              {isBn
                ? 'ডিফল্টভাবে সিমুলেটেড/অফলাইন মোড সক্রিয় থাকে — কোনো এসএমএস ডিভাইসের বাইরে যায় না। শুধুমাত্র প্রশাসক সক্রিয়ভাবে লাইভ গেটওয়ে কনফিগার করলে তবেই পাঠানো হয়।'
                : 'Simulated/offline mode is the default — no SMS leaves this device. Messages are transmitted only after an administrator explicitly enables a live HTTP gateway.'}
            </p>
          </div>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold border ${
            liveActive
              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
              : 'bg-amber-50 text-amber-800 border-amber-200'
          }`}
        >
          {liveActive ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
          {liveActive
            ? isBn
              ? 'লাইভ গেটওয়ে সক্রিয়'
              : 'Live gateway enabled'
            : isBn
              ? 'সিমুলেটেড / অফলাইন মোড'
              : 'Simulated / offline mode'}
        </span>
      </div>

      <div
        className={`rounded-xl border p-3.5 text-xs flex items-start gap-2.5 ${
          liveActive
            ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
            : 'bg-slate-50 border-slate-200 text-slate-700'
        }`}
      >
        <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="space-y-1">
          {liveActive ? (
            <p>
              {isBn
                ? `সক্রিয় লাইভ গেটওয়ে: ${savedConfig?.providerName || 'HTTP SMS Gateway'} (${savedConfig?.method} ${savedConfig?.endpointUrl}). মেসেজ কিউতে থাকা এসএমএস এই গেটওয়ের মাধ্যমে পাঠানো হবে।`
                : `Active live gateway: ${savedConfig?.providerName || 'HTTP SMS Gateway'} (${savedConfig?.method} ${savedConfig?.endpointUrl}). Queued SMS messages will be sent through this gateway.`}
            </p>
          ) : (
            <p>
              {isBn
                ? 'বর্তমানে TestMessagingAdapter (সিমুলেটেড) ব্যবহার হচ্ছে। কোনো নেটওয়ার্ক অনুরোধ বা বাহ্যিক ডেটা প্রেরণ হবে না।'
                : 'Currently using TestMessagingAdapter (simulated). No network requests or external data transmission will occur.'}
            </p>
          )}
          {hasUnsavedToggle && (
            <p className="font-semibold text-amber-800">
              {isBn
                ? 'উপরের টগল পরিবর্তন এখনো সংরক্ষিত হয়নি — সংরক্ষণ না করা পর্যন্ত আগের মোড সক্রিয় থাকবে।'
                : 'The enable toggle has unsaved changes — the previously saved mode remains active until you save.'}
            </p>
          )}
        </div>
      </div>

      <div className="rounded-xl border border-sky-200 bg-sky-50/70 p-3.5 text-[11px] text-sky-900">
        {isBn
          ? 'নেটওয়ার্ক পথ: ডেস্কটপ অ্যাপে এসএমএস মেইন-প্রসেসের নিরাপদ HTTP ব্রিজ দিয়ে পাঠানো হয়। ব্রাউজার/PWA মোডে সরাসরি গেটওয়েতে অনুরোধ যায়, তাই গেটওয়েতে CORS অনুমোদন থাকা প্রয়োজন; না থাকলে "CORS" ত্রুটি দেখাবে এবং ডেস্কটপ অ্যাপ ব্যবহার করতে হবে।'
          : 'Network path: the Desktop App sends SMS through the secure main-process HTTP bridge (no renderer CORS restriction). Browser/PWA mode calls the gateway directly, so the gateway must allow CORS; otherwise an actionable CORS error is shown and the Desktop App should be used.'}
      </div>

      {loading ? (
        <p className="text-xs text-slate-500">{isBn ? 'সেটিংস লোড হচ্ছে...' : 'Loading settings...'}</p>
      ) : (
        <form onSubmit={handleSave} className="space-y-5">
          <label
            htmlFor="sms-gateway-enabled"
            className="flex items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 cursor-pointer"
          >
            <input
              id="sms-gateway-enabled"
              type="checkbox"
              checked={config.enabled}
              onChange={(e) => updateField('enabled', e.target.checked)}
              className="mt-0.5 w-4 h-4 text-indigo-600 rounded border-slate-300 focus:ring-indigo-500"
            />
            <span className="text-xs text-slate-700">
              <span className="block font-bold text-slate-800">
                {isBn ? 'লাইভ এসএমএস গেটওয়ে সক্রিয় করুন' : 'Enable live SMS gateway'}
              </span>
              {isBn
                ? 'সক্রিয় করা হলে এবং বৈধ কনফিগারেশন সংরক্ষিত হলে মেসেজ কিউ থেকে বাহ্যিক HTTP গেটওয়েতে এসএমএস পাঠানো হবে।'
                : 'When enabled with a valid configuration, queued messages will be submitted to the configured external HTTP gateway.'}
            </span>
          </label>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="sms-provider-name" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'প্রদানকারীর নাম (ঐচ্ছিক)' : 'Provider name (optional)'}
              </label>
              <input
                id="sms-provider-name"
                type="text"
                value={config.providerName}
                onChange={(e) => updateField('providerName', e.target.value)}
                placeholder={isBn ? 'যেমন: স্থানীয় বাল্ক এসএমএস গেটওয়ে' : 'e.g. Local Bulk SMS Gateway'}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="sms-sender-id" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'সেন্ডার আইডি (ঐচ্ছিক)' : 'Sender ID (optional)'}
              </label>
              <input
                id="sms-sender-id"
                type="text"
                value={config.senderId}
                onChange={(e) => updateField('senderId', e.target.value)}
                placeholder={isBn ? 'যেমন: SCHOOL' : 'e.g. SCHOOL'}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2 space-y-1.5">
              <label htmlFor="sms-endpoint-url" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'গেটওয়ে এন্ডপয়েন্ট URL' : 'Gateway endpoint URL'}
              </label>
              <input
                id="sms-endpoint-url"
                type="url"
                value={config.endpointUrl}
                onChange={(e) => updateField('endpointUrl', e.target.value)}
                placeholder="https://sms-gateway.example.com/api/send"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
              <p className="text-[11px] text-slate-500">
                {isBn
                  ? 'HTTPS বাধ্যতামূলক (শুধুমাত্র localhost/127.0.0.1 এ HTTP অনুমোদিত)।'
                  : 'HTTPS is required (HTTP is allowed only for localhost/127.0.0.1).'}
              </p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="sms-method" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'HTTP মেথড' : 'HTTP method'}
              </label>
              <select
                id="sms-method"
                value={config.method}
                onChange={(e) => updateField('method', e.target.value as SmsGatewayMethod)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              >
                <option value="GET">GET</option>
                <option value="POST">POST</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="sms-auth-mode" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'প্রমাণীকরণ পদ্ধতি' : 'Authentication mode'}
              </label>
              <select
                id="sms-auth-mode"
                value={config.authMode}
                onChange={(e) => {
                  const nextMode = e.target.value as SmsGatewayAuthMode;
                  setConfig((prev) => ({
                    ...prev,
                    authMode: nextMode,
                    apiKey: nextMode === 'none' ? '' : prev.apiKey,
                  }));
                  if (nextMode === 'none') setApiKeyInput('');
                }}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              >
                <option value="none">{isBn ? 'কোনোটি নয়' : 'None'}</option>
                <option value="query">{isBn ? 'কোয়েরি প্যারামিটার API key' : 'Query parameter API key'}</option>
                <option value="header">{isBn ? 'HTTP হেডার টোকেন' : 'HTTP header token'}</option>
              </select>
            </div>

            {config.authMode === 'header' && (
              <>
                <div className="space-y-1.5">
                  <label htmlFor="sms-api-key-header" className="block text-xs font-semibold text-slate-700">
                    {isBn ? 'API key হেডারের নাম' : 'API key header name'}
                  </label>
                  <input
                    id="sms-api-key-header"
                    type="text"
                    value={config.apiKeyHeader}
                    onChange={(e) => updateField('apiKeyHeader', e.target.value)}
                    placeholder="Authorization"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="sms-api-key-prefix" className="block text-xs font-semibold text-slate-700">
                    {isBn ? 'হেডার উপসর্গ (ঐচ্ছিক)' : 'Header prefix (optional)'}
                  </label>
                  <input
                    id="sms-api-key-prefix"
                    type="text"
                    value={config.apiKeyHeaderPrefix}
                    onChange={(e) => updateField('apiKeyHeaderPrefix', e.target.value)}
                    placeholder="Bearer"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                  />
                </div>
              </>
            )}

            {config.authMode === 'query' && (
              <div className="space-y-1.5">
                <label htmlFor="sms-api-key-query-param" className="block text-xs font-semibold text-slate-700">
                  {isBn ? 'API key কোয়েরি প্যারামিটার' : 'API key query parameter'}
                </label>
                <input
                  id="sms-api-key-query-param"
                  type="text"
                  value={config.apiKeyQueryParam}
                  onChange={(e) => updateField('apiKeyQueryParam', e.target.value)}
                  placeholder="api_key"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                />
              </div>
            )}
          </div>

          {config.authMode !== 'none' && (
            <div className="space-y-1.5">
              <label htmlFor="sms-api-key" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'API key / টোকেন' : 'API key / token'}
              </label>
              <input
                id="sms-api-key"
                type="password"
                autoComplete="off"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  hasSavedApiKey
                    ? isBn
                      ? `সংরক্ষিত: ${maskSmsGatewaySecret(savedConfig?.apiKey || '')} (অপরিবর্তিত রাখতে খালি রাখুন)`
                      : `Saved: ${maskSmsGatewaySecret(savedConfig?.apiKey || '')} (leave blank to keep)`
                    : isBn
                      ? 'API key / টোকেন লিখুন'
                      : 'Enter API key / token'
                }
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
              <p className="text-[11px] text-slate-500">
                {isBn
                  ? 'কী এনক্রিপ্টেড ব্যাকআপে সংরক্ষিত হতে পারে; কখনো লগ বা স্ক্রিনে সম্পূর্ণ দেখানো হয় না।'
                  : 'The key may be stored in encrypted backups; it is never logged or displayed in full.'}
              </p>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="sms-recipient-param" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'প্রাপকের প্যারামিটার নাম' : 'Recipient parameter name'}
              </label>
              <input
                id="sms-recipient-param"
                type="text"
                value={config.recipientParam}
                onChange={(e) => updateField('recipientParam', e.target.value)}
                placeholder="number"
                disabled={Boolean(config.payloadTemplate)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono disabled:bg-slate-100 disabled:text-slate-400 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sms-message-param" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'বার্তার প্যারামিটার নাম' : 'Message parameter name'}
              </label>
              <input
                id="sms-message-param"
                type="text"
                value={config.messageParam}
                onChange={(e) => updateField('messageParam', e.target.value)}
                placeholder="message"
                disabled={Boolean(config.payloadTemplate)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono disabled:bg-slate-100 disabled:text-slate-400 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sms-sender-param" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'সেন্ডারের প্যারামিটার নাম (ঐচ্ছিক)' : 'Sender parameter name (optional)'}
              </label>
              <input
                id="sms-sender-param"
                type="text"
                value={config.senderParam}
                onChange={(e) => updateField('senderParam', e.target.value)}
                placeholder="senderid"
                disabled={Boolean(config.payloadTemplate)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono disabled:bg-slate-100 disabled:text-slate-400 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
          </div>

          {config.method === 'POST' && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="sms-post-format" className="block text-xs font-semibold text-slate-700">
                  {isBn ? 'POST পেলোড ফরম্যাট' : 'POST payload format'}
                </label>
                <select
                  id="sms-post-format"
                  value={config.postFormat}
                  onChange={(e) => updateField('postFormat', e.target.value as SmsGatewayPostFormat)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                >
                  <option value="form">{isBn ? 'Form URL-encoded' : 'Form URL-encoded'}</option>
                  <option value="json">JSON</option>
                </select>
              </div>
              <div className="md:col-span-2 space-y-1.5">
                <label htmlFor="sms-payload-template" className="block text-xs font-semibold text-slate-700">
                  {isBn ? 'কাস্টম পেলোড টেমপ্লেট (ঐচ্ছিক)' : 'Custom payload template (optional)'}
                </label>
                <textarea
                  id="sms-payload-template"
                  rows={2}
                  value={config.payloadTemplate}
                  onChange={(e) => updateField('payloadTemplate', e.target.value)}
                  placeholder='{"to":"{{recipient}}","message":"{{message}}","sender":"{{sender}}"}'
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                />
                <p className="text-[11px] text-slate-500">
                  {isBn
                    ? 'প্লেসহোল্ডার: {{recipient}}, {{message}}, {{sender}}, {{apiKey}}। খালি রাখলে উপরের প্যারামিটার নাম ব্যবহার হবে।'
                    : 'Placeholders: {{recipient}}, {{message}}, {{sender}}, {{apiKey}}. Leave blank to use the parameter names above.'}
                </p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="sms-success-matcher" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'সাফল্য ম্যাচার (ঐচ্ছিক)' : 'Success matcher (optional)'}
              </label>
              <input
                id="sms-success-matcher"
                type="text"
                value={config.successMatcher}
                onChange={(e) => updateField('successMatcher', e.target.value)}
                placeholder={isBn ? 'যেমন: 202 অথবা /success/i' : 'e.g. 202 or /success/i'}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sms-failure-matcher" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'ব্যর্থতা ম্যাচার (ঐচ্ছিক)' : 'Failure matcher (optional)'}
              </label>
              <input
                id="sms-failure-matcher"
                type="text"
                value={config.failureMatcher}
                onChange={(e) => updateField('failureMatcher', e.target.value)}
                placeholder={isBn ? 'যেমন: error অথবা /failed/i' : 'e.g. error or /failed/i'}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="sms-timeout-ms" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'টাইমআউট (ms)' : 'Timeout (ms)'}
              </label>
              <input
                id="sms-timeout-ms"
                type="number"
                min={1000}
                max={60000}
                step={1000}
                value={config.timeoutMs}
                onChange={(e) => updateField('timeoutMs', Number(e.target.value))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sms-max-attempts" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'সর্বোচ্চ প্রচেষ্টা' : 'Max attempts'}
              </label>
              <input
                id="sms-max-attempts"
                type="number"
                min={1}
                max={10}
                step={1}
                value={config.maxAttempts}
                onChange={(e) => updateField('maxAttempts', Number(e.target.value))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sms-retry-base-ms" className="block text-xs font-semibold text-slate-700">
                {isBn ? 'পুনঃপ্রচেষ্টা বিলম্ব ভিত্তি (ms)' : 'Retry base delay (ms)'}
              </label>
              <input
                id="sms-retry-base-ms"
                type="number"
                min={1000}
                max={3600000}
                step={1000}
                value={config.retryBaseDelayMs}
                onChange={(e) => updateField('retryBaseDelayMs', Number(e.target.value))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
              />
            </div>
          </div>

          {errors.length > 0 && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-800 space-y-1">
              <p className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" />
                {isBn ? 'নিম্নলিখিত ত্রুটি সংশোধন করুন:' : 'Please fix the following errors:'}
              </p>
              <ul className="list-disc pl-5 space-y-0.5">
                {errors.map((err, index) => (
                  <li key={index}>{err}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-slate-100">
            <button
              type="submit"
              disabled={saving || loading}
              className="inline-flex items-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow-sm transition-colors disabled:opacity-60 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>
                {saving
                  ? isBn
                    ? 'সংরক্ষণ হচ্ছে...'
                    : 'Saving...'
                  : isBn
                    ? 'এসএমএস সেটিংস সংরক্ষণ করুন'
                    : 'Save SMS gateway settings'}
              </span>
            </button>

            <button
              type="button"
              onClick={handleProcessQueue}
              disabled={processingQueue || saving}
              className="inline-flex items-center gap-2 px-4 py-2.5 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-xl border border-slate-200 transition-colors disabled:opacity-60 cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${processingQueue ? 'animate-spin' : ''}`} />
              <span>
                {processingQueue
                  ? isBn
                    ? 'কিউ প্রক্রিয়াকরণ হচ্ছে...'
                    : 'Processing queue...'
                  : isBn
                    ? 'অপেক্ষমাণ এসএমএস কিউ এখনই প্রক্রিয়া করুন'
                    : 'Process pending SMS queue now'}
              </span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
