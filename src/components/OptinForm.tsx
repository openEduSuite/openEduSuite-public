import { useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';

type FormState = 'idle' | 'submitting' | 'success' | 'error';

/**
 * Opt-in-Signup-Formular (Erprobungskonzept §3.6) — öffentliche Landing-Page.
 * Felder: Vorname, Nachname, E-Mail. Die E-Mail wird im Prozess bestätigt
 * (Keycloak VERIFY_EMAIL via execute-actions-email). Die Domain-Whitelist
 * (@*.example.com, @*.tobias-weiss.org, @*.graphwiz.ai) wird serverseitig
 * (/api/optin) geprüft. openEduSuite-Portal-Stil (Tailwind).
 */
export default function OptinForm() {
  const { t } = useTranslation();
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [state, setState] = useState<FormState>('idle');
  const [errorMessage, setErrorMessage] = useState('');

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (state === 'submitting') return;
      setState('submitting');
      setErrorMessage('');
      try {
        const res = await fetch('/api/optin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ firstName, lastName, email }),
        });
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.error || t('optin.error'));
        }
        setState('success');
      } catch (err) {
        setState('error');
        setErrorMessage(err instanceof Error ? err.message : t('optin.error'));
      }
    },
    [firstName, lastName, email, state, t],
  );

  if (state === 'success') {
    return (
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white/80 dark:bg-gray-900/80 p-6 text-center shadow-sm">
        <div className="mb-2 text-3xl" aria-hidden="true">✓</div>
        <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
          {t('optin.successTitle')}
        </p>
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
          {t('optin.successBody')}
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white/80 dark:bg-gray-900/80 p-6 shadow-sm">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
        {t('optin.title')}
      </h2>
      <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
        {t('optin.subtitle')}
      </p>

      <form onSubmit={handleSubmit} className="mt-4 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="optin-firstName" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t('optin.firstName')}
            </label>
            <input
              id="optin-firstName"
              type="text"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              placeholder={t('optin.firstNamePlaceholder')}
              maxLength={100}
              required
            />
          </div>
          <div>
            <label htmlFor="optin-lastName" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t('optin.lastName')}
            </label>
            <input
              id="optin-lastName"
              type="text"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              placeholder={t('optin.lastNamePlaceholder')}
              maxLength={100}
              required
            />
          </div>
        </div>

        <div>
          <label htmlFor="optin-email" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t('optin.email')}
          </label>
          <input
            id="optin-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
            placeholder={t('optin.emailPlaceholder')}
            maxLength={254}
            required
          />
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {t('optin.emailHint')}
          </p>
        </div>

        {state === 'error' && (
          <p className="text-sm text-red-600 dark:text-red-400" role="alert">
            {errorMessage}
          </p>
        )}

        <div className="flex items-center gap-3">
          <button
            type="submit"
            disabled={state === 'submitting'}
            className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-700 transition-colors disabled:opacity-60"
          >
            {state === 'submitting' ? t('optin.sending') : t('optin.submit')}
          </button>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t('optin.notice')}
          </p>
        </div>
      </form>
    </div>
  );
}