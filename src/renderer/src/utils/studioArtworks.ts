import crystalMobius from '../assets/studio/crystal-mobius.jpg';
import crystalWelcome from '../assets/studio/crystal-welcome.jpg';
import museSculptureHero from '../assets/studio/muse-sculpture-hero.jpg';
import privacyLens from '../assets/studio/privacy-lens.jpg';
import proxyPrism from '../assets/studio/proxy-prism.jpg';
import emptyGalleryArt from '../assets/empty-gallery-art.jpg';

export interface StudioArtworkSpec {
  id: string;
  cardImage: string;
  cardObjectPosition: string;
  cardScale: number;
  spotlightImage: string;
  spotlightObjectPosition: string;
  spotlightScale: number;
  cardTint: string;
  spotlightGrade: string;
  railBarColor: string;
  orbBg: string;
  focusGlow: string;
  focusRing: string;
  avatarGradient: string;
  orbitPrimary: string;
  orbitSecondary: string;
  /** Cake Couch stage morph aura (rotates & reshapes smoothly on account focus switch) */
  morphPrimary: string;
  morphSecondary: string;
  morphRadius: string;
  morphRotation: number;
}

const ARTWORK_SPECS: StudioArtworkSpec[] = [
  {
    id: 'rose-obsidian',
    cardImage: crystalWelcome,
    cardObjectPosition: '78% 50%',
    cardScale: 1.06,
    spotlightImage: museSculptureHero,
    spotlightObjectPosition: '62% 46%',
    spotlightScale: 1.04,
    cardTint:
      'linear-gradient(155deg, rgba(167,139,250,0.22) 0%, rgba(244,114,182,0.16) 52%, rgba(26,27,46,0.42) 100%)',
    spotlightGrade:
      'radial-gradient(280px circle at 20% 15%, rgba(167,139,250,0.30), transparent 62%), radial-gradient(260px circle at 85% 24%, rgba(52,211,153,0.22), transparent 60%), linear-gradient(180deg, rgba(26,27,46,0.08) 0%, rgba(26,27,46,0.02) 44%, rgba(26,27,46,0.52) 100%)',
    railBarColor: '#6E5FF2',
    orbBg: '#6E5FF2',
    focusGlow: 'rgba(110, 95, 242, 0.30)',
    focusRing: 'rgba(110, 95, 242, 0.34)',
    avatarGradient: 'linear-gradient(135deg, #6E5FF2, #9F8BFF)',
    orbitPrimary: '#7C6BFF',
    orbitSecondary: '#2EC9A7',
    morphPrimary: 'radial-gradient(circle at 38% 36%, rgba(139, 122, 255, 0.28), rgba(46, 201, 167, 0.14) 54%, transparent 74%)',
    morphSecondary: 'radial-gradient(circle at 60% 60%, rgba(62, 214, 186, 0.22), transparent 70%)',
    morphRadius: '44% 56% 62% 38% / 48% 42% 58% 52%',
    morphRotation: 0,
  },
  {
    id: 'amber-ceramic',
    cardImage: crystalMobius,
    cardObjectPosition: '50% 50%',
    cardScale: 1.12,
    spotlightImage: crystalMobius,
    spotlightObjectPosition: '50% 44%',
    spotlightScale: 1.08,
    cardTint:
      'linear-gradient(155deg, rgba(129,140,248,0.20) 0%, rgba(251,191,36,0.20) 55%, rgba(26,27,46,0.42) 100%)',
    spotlightGrade:
      'radial-gradient(280px circle at 22% 16%, rgba(251,191,36,0.28), transparent 62%), radial-gradient(260px circle at 82% 24%, rgba(167,139,250,0.24), transparent 60%), linear-gradient(180deg, rgba(26,27,46,0.08) 0%, rgba(26,27,46,0.02) 44%, rgba(26,27,46,0.52) 100%)',
    railBarColor: '#F59E0B',
    orbBg: '#E68A1E',
    focusGlow: 'rgba(245, 158, 11, 0.26)',
    focusRing: 'rgba(245, 158, 11, 0.30)',
    avatarGradient: 'linear-gradient(135deg, #E68A1E, #FBBF24)',
    orbitPrimary: '#F59E0B',
    orbitSecondary: '#8B7BFF',
    morphPrimary: 'radial-gradient(circle at 38% 36%, rgba(246, 173, 85, 0.24), rgba(145, 130, 255, 0.16) 54%, transparent 74%)',
    morphSecondary: 'radial-gradient(circle at 60% 60%, rgba(155, 138, 255, 0.20), transparent 70%)',
    morphRadius: '60% 40% 38% 62% / 55% 60% 40% 45%',
    morphRotation: 42,
  },
  {
    id: 'prism-violet',
    cardImage: proxyPrism,
    cardObjectPosition: '50% 50%',
    cardScale: 1.14,
    spotlightImage: proxyPrism,
    spotlightObjectPosition: '50% 42%',
    spotlightScale: 1.08,
    cardTint:
      'linear-gradient(150deg, rgba(139,92,246,0.26) 0%, rgba(56,189,248,0.18) 55%, rgba(26,27,46,0.42) 100%)',
    spotlightGrade:
      'radial-gradient(280px circle at 22% 16%, rgba(139,92,246,0.32), transparent 62%), radial-gradient(260px circle at 82% 24%, rgba(56,189,248,0.26), transparent 60%), linear-gradient(180deg, rgba(26,27,46,0.08) 0%, rgba(26,27,46,0.02) 44%, rgba(26,27,46,0.52) 100%)',
    railBarColor: '#8B5CF6',
    orbBg: '#6E5FF2',
    focusGlow: 'rgba(110, 95, 242, 0.30)',
    focusRing: 'rgba(139, 92, 246, 0.34)',
    avatarGradient: 'linear-gradient(135deg, #6E5FF2, #38BDF8)',
    orbitPrimary: '#8B5CF6',
    orbitSecondary: '#38BDF8',
    morphPrimary: 'radial-gradient(circle at 38% 36%, rgba(124, 107, 255, 0.28), rgba(56, 189, 248, 0.16) 54%, transparent 74%)',
    morphSecondary: 'radial-gradient(circle at 60% 60%, rgba(46, 201, 167, 0.20), transparent 70%)',
    morphRadius: '38% 62% 54% 46% / 64% 38% 62% 36%',
    morphRotation: 88,
  },
  {
    id: 'emerald-aperture',
    cardImage: privacyLens,
    cardObjectPosition: '50% 50%',
    cardScale: 1.12,
    spotlightImage: privacyLens,
    spotlightObjectPosition: '48% 42%',
    spotlightScale: 1.08,
    cardTint:
      'linear-gradient(155deg, rgba(46,201,167,0.24) 0%, rgba(96,165,250,0.16) 55%, rgba(26,27,46,0.42) 100%)',
    spotlightGrade:
      'radial-gradient(280px circle at 20% 16%, rgba(46,201,167,0.30), transparent 62%), radial-gradient(260px circle at 84% 22%, rgba(129,140,248,0.22), transparent 60%), linear-gradient(180deg, rgba(26,27,46,0.08) 0%, rgba(26,27,46,0.02) 44%, rgba(26,27,46,0.52) 100%)',
    railBarColor: '#2BBFA3',
    orbBg: '#179E84',
    focusGlow: 'rgba(43, 191, 163, 0.28)',
    focusRing: 'rgba(43, 191, 163, 0.34)',
    avatarGradient: 'linear-gradient(135deg, #179E84, #34D399)',
    orbitPrimary: '#2BBFA3',
    orbitSecondary: '#7C6BFF',
    morphPrimary: 'radial-gradient(circle at 38% 36%, rgba(43, 191, 163, 0.28), rgba(124, 107, 255, 0.14) 54%, transparent 74%)',
    morphSecondary: 'radial-gradient(circle at 60% 60%, rgba(139, 122, 255, 0.22), transparent 70%)',
    morphRadius: '54% 46% 42% 58% / 40% 58% 42% 60%',
    morphRotation: 132,
  },
  {
    id: 'sky-quartz',
    cardImage: emptyGalleryArt,
    cardObjectPosition: '50% 50%',
    cardScale: 1.12,
    spotlightImage: crystalWelcome,
    spotlightObjectPosition: '66% 48%',
    spotlightScale: 1.06,
    cardTint:
      'linear-gradient(155deg, rgba(56,189,248,0.24) 0%, rgba(129,140,248,0.18) 55%, rgba(26,27,46,0.42) 100%)',
    spotlightGrade:
      'radial-gradient(280px circle at 20% 16%, rgba(56,189,248,0.28), transparent 62%), radial-gradient(260px circle at 84% 22%, rgba(129,140,248,0.26), transparent 60%), linear-gradient(180deg, rgba(26,27,46,0.08) 0%, rgba(26,27,46,0.02) 44%, rgba(26,27,46,0.52) 100%)',
    railBarColor: '#38BDF8',
    orbBg: '#3B82F6',
    focusGlow: 'rgba(59, 130, 246, 0.26)',
    focusRing: 'rgba(56, 189, 248, 0.32)',
    avatarGradient: 'linear-gradient(135deg, #3B82F6, #60A5FA)',
    orbitPrimary: '#38BDF8',
    orbitSecondary: '#818CF8',
    morphPrimary: 'radial-gradient(circle at 38% 36%, rgba(56, 189, 248, 0.26), rgba(139, 122, 255, 0.16) 54%, transparent 74%)',
    morphSecondary: 'radial-gradient(circle at 60% 60%, rgba(52, 211, 153, 0.20), transparent 70%)',
    morphRadius: '48% 52% 58% 42% / 56% 44% 56% 44%',
    morphRotation: 176,
  },
  {
    id: 'gold-prism',
    cardImage: museSculptureHero,
    cardObjectPosition: '62% 48%',
    cardScale: 1.08,
    spotlightImage: museSculptureHero,
    spotlightObjectPosition: '62% 46%',
    spotlightScale: 1.04,
    cardTint:
      'linear-gradient(155deg, rgba(244,114,182,0.20) 0%, rgba(167,139,250,0.20) 55%, rgba(26,27,46,0.42) 100%)',
    spotlightGrade:
      'radial-gradient(280px circle at 22% 16%, rgba(244,114,182,0.26), transparent 62%), radial-gradient(260px circle at 82% 24%, rgba(124,107,255,0.24), transparent 60%), linear-gradient(180deg, rgba(26,27,46,0.08) 0%, rgba(26,27,46,0.02) 44%, rgba(26,27,46,0.52) 100%)',
    railBarColor: '#EC5278',
    orbBg: '#E1466E',
    focusGlow: 'rgba(236, 82, 120, 0.26)',
    focusRing: 'rgba(236, 82, 120, 0.30)',
    avatarGradient: 'linear-gradient(135deg, #EC5278, #A78BFA)',
    orbitPrimary: '#EC5278',
    orbitSecondary: '#8B7BFF',
    morphPrimary: 'radial-gradient(circle at 38% 36%, rgba(236, 82, 120, 0.22), rgba(139, 122, 255, 0.18) 54%, transparent 74%)',
    morphSecondary: 'radial-gradient(circle at 60% 60%, rgba(46, 201, 167, 0.20), transparent 70%)',
    morphRadius: '58% 42% 48% 52% / 44% 56% 44% 56%',
    morphRotation: 224,
  },
];

export function resolveStudioArtwork(colorTag?: string | null, index = 0): StudioArtworkSpec {
  if (colorTag) {
    const normalized = colorTag.toLowerCase();
    if (normalized.includes('f4b8c7') || normalized.includes('fbdce4') || normalized.includes('ec4899') || normalized.includes('fb7185')) {
      return ARTWORK_SPECS[0]!;
    }
    if (normalized.includes('f7c99b') || normalized.includes('fde4c8') || normalized.includes('f59e0b')) {
      return ARTWORK_SPECS[1]!;
    }
    if (normalized.includes('cfc7fa') || normalized.includes('e5e0fe') || normalized.includes('8b5cf6')) {
      return ARTWORK_SPECS[2]!;
    }
    if (normalized.includes('b2ecc8') || normalized.includes('d2f6e1') || normalized.includes('10b981')) {
      return ARTWORK_SPECS[3]!;
    }
    if (normalized.includes('b9e0fd') || normalized.includes('d8eeff') || normalized.includes('3b82f6')) {
      return ARTWORK_SPECS[4]!;
    }
    if (normalized.includes('fbe396') || normalized.includes('fef1c3') || normalized.includes('eab308')) {
      return ARTWORK_SPECS[5]!;
    }
  }
  return ARTWORK_SPECS[Math.abs(index) % ARTWORK_SPECS.length]!;
}

export { museSculptureHero, proxyPrism, privacyLens, crystalWelcome, crystalMobius };
