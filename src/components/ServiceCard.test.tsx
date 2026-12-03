import { describe, expect, it, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n';
import ServiceCard from './ServiceCard';
import type { PortalService } from '../config';

const fixture: PortalService = {
  id: 'keycloak',
  category: 'identity',
  launchUrl: 'https://id.example.org/realms/example/account/',
  ssoEnabled: true,
  icon: '🔐',
};

function renderAt() {
  return render(
    <I18nextProvider i18n={i18n}>
      <ServiceCard service={fixture} />
    </I18nextProvider>,
  );
}

describe('ServiceCard', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('de');
  });

  it('renders the localized name and description', () => {
    renderAt();
    expect(screen.getByText('Keycloak SSO')).toBeInTheDocument();
    expect(screen.getByText(/Single-Sign-On-Identitätsanbieter/)).toBeInTheDocument();
  });

  it('does not render a lifecycle status badge (monitoring covers availability)', () => {
    renderAt();
    expect(screen.queryByText('Live')).not.toBeInTheDocument();
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.queryByText('Geplant')).not.toBeInTheDocument();
  });

  it('renders no SSO indicator at all (SSO is universal for every catalog app)', async () => {
    // The blue SSO badges were removed — SSO availability is enforced by the
    // per-app blackbox tests (tests/sso/pw/pw-*-sso.mjs + check-sso-matrix.mjs),
    // not signalled per tile.
    renderAt();
    expect(screen.queryByText('SSO')).not.toBeInTheDocument();
  });

  it('updates when the language changes', async () => {
    renderAt();
    expect(screen.getByText(/Single-Sign-On-Identitätsanbieter/)).toBeInTheDocument();
    await i18n.changeLanguage('fr');
    expect(screen.getByText(/Fournisseur d'identité Single Sign-On/)).toBeInTheDocument();
  });

  it('keeps brand names identical across locales', async () => {
    renderAt();
    expect(screen.getByText('Keycloak SSO')).toBeInTheDocument();
    await i18n.changeLanguage('zh');
    expect(screen.getByText('Keycloak SSO')).toBeInTheDocument();
  });

  it('renders tiles as uniform squares (aspect-square) with a flex column layout', () => {
    renderAt();
    const card = screen.getByRole('link');
    expect(card.className).toContain('aspect-square');
    expect(card.className).toContain('flex');
    expect(card.className).toContain('overflow-hidden');
  });

  it('clamps the description so text never overlaps the square tile', () => {
    renderAt();
    const card = screen.getByRole('link');
    const desc = card.querySelector('p');
    expect(desc).not.toBeNull();
    expect(desc?.className).toMatch(/line-clamp|truncate/);
    // Der Beschreibungsabschnitt nimmt nur den verbleibenden Platz ein.
    expect(card.className).toMatch(/flex-col/);
  });
});
