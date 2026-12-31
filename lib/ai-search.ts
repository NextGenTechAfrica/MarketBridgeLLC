/**
 * MarketBridge Intelligent Search & Recommendation System
 * Provides keyword/synonym expansion, typo tolerance, category matching,
 * and relevance ranking across active listings.
 */

import { createClient } from '@/lib/supabase/client';

// Lowercase MarketBridge categories and rich student-friendly synonyms
const CATEGORY_SYNONYMS: Record<string, string[]> = {
    laptops: [
        'laptop', 'laptops', 'macbook', 'notebook', 'ultrabook', 'chromebook',
        'computer', 'pc', 'desktop', 'dell', 'hp', 'lenovo', 'thinkpad',
        'asus', 'acer', 'surface', 'm1', 'm2', 'm3', 'laptop stand', 'stand',
    ],
    gadgets: [
        'gadget', 'gadgets', 'phone', 'phones', 'iphone', 'samsung', 'android',
        'pixel', 'tecno', 'infinix', 'tablet', 'ipad', 'power bank', 'powerbank',
        'charger', 'cable', 'earpod', 'airpod', 'earphone', 'headphone',
        'speaker', 'smartwatch', 'watch', 'anker', 'tech', 'electronics', 'electronic',
    ],
    beauty: [
        'beauty', 'cream', 'creams', 'lotion', 'skincare', 'skin', 'cleanser',
        'moisturizer', 'moisturiser', 'sunscreen', 'spf', 'serum', 'toner',
        'face wash', 'soap', 'body wash', 'scrub', 'cosmetic', 'cosmetics',
        'makeup', 'lipstick', 'gloss', 'foundation', 'perfume', 'fragrance',
        'cologne', 'deodorant', 'wig', 'wigs', 'hair', 'braid', 'nail', 'nails',
    ],
    fashion: [
        'fashion', 'cloth', 'clothes', 'clothing', 'shirt', 'tshirt', 't-shirt',
        'hoodie', 'jacket', 'dress', 'gown', 'skirt', 'trouser', 'trousers',
        'jean', 'jeans', 'pant', 'pants', 'short', 'shorts', 'wear', 'outfit',
        'shoe', 'shoes', 'sneaker', 'sneakers', 'slide', 'slides', 'slipper',
        'bag', 'bags', 'tote', 'backpack', 'purse', 'cap', 'hat', 'belt', 'watch',
    ],
    books: [
        'book', 'books', 'textbook', 'textbooks', 'novel', 'novels', 'journal',
        'notebook', 'note', 'notes', 'past question', 'past questions', 'handout',
        'study', 'material', 'materials', 'calculus', 'math', 'physics',
        'chemistry', 'biology', 'law', 'medicine', 'accounting', 'economics',
        'ebook', 'pdf', 'dictionary', 'library',
    ],
    food: [
        'food', 'foods', 'meal', 'meals', 'lunch', 'dinner', 'breakfast',
        'jollof', 'rice', 'chicken', 'beef', 'shawarma', 'burger', 'pizza',
        'pasta', 'noodles', 'indomie', 'snack', 'snacks', 'cake', 'pastry',
        'drink', 'drinks', 'juice', 'smoothie', 'beverage', 'catering', 'plantain',
        'suya', 'grill', 'grilled', 'combo', 'pack',
    ],
    furniture: [
        'furniture', 'table', 'tables', 'desk', 'desks', 'study table',
        'chair', 'chairs', 'bed', 'mattress', 'foam', 'pillow', 'shelf',
        'wardrobe', 'cabinet', 'stool', 'lamp', 'mirror', 'rug', 'curtain',
        'bedside', 'foldable', 'decor',
    ],
    properties: [
        'property', 'properties', 'hostel', 'hostels', 'room', 'rooms',
        'accommodation', 'apartment', 'flat', 'lodge', 'bedspace', 'bed space',
        'rent', 'rental', 'deposit', 'reservation', 'housing', 'house', 'studio',
        'selfcon', 'self-con', 'roommate',
    ],
    vehicles: [
        'vehicle', 'vehicles', 'car', 'cars', 'auto', 'bike', 'bicycle',
        'scooter', 'motorcycle', 'okada', 'helmet', 'lock', 'bike lock',
        'tyre', 'tire', 'parts', 'toyota', 'honda', 'mercedes', 'lexus',
    ],
    services: [
        'service', 'services', 'gig', 'gigs', 'cv', 'resume', 'linkedin',
        'design', 'graphic', 'graphics', 'logo', 'video', 'editing', 'photo',
        'photography', 'tutor', 'tutoring', 'lesson', 'coaching', 'assignment',
        'project', 'coding', 'website', 'web', 'repair', 'laundry', 'barber',
        'makeup artist', 'hairstyling', 'delivery', 'errand', 'review',
    ],
};

// Focused concept clusters so words like "laptop" or "cream" pull directly related items
const TERM_CLUSTERS: string[][] = [
    ['laptop', 'macbook', 'notebook', 'ultrabook', 'chromebook', 'computer', 'pc', 'dell', 'hp', 'lenovo', 'thinkpad', 'asus', 'acer', 'laptop stand'],
    ['cream', 'lotion', 'skincare', 'cleanser', 'moisturizer', 'moisturiser', 'sunscreen', 'spf', 'serum', 'toner', 'soap', 'body wash', 'cosmetic'],
    ['phone', 'iphone', 'samsung', 'android', 'pixel', 'tecno', 'infinix', 'smartphone', 'mobile'],
    ['power bank', 'powerbank', 'charger', 'battery', 'cable', 'adapter', 'anker'],
    ['earpod', 'airpod', 'earphone', 'headphone', 'earbud', 'speaker', 'bluetooth'],
    ['bag', 'tote', 'backpack', 'satchel', 'purse', 'handbag'],
    ['shoe', 'sneaker', 'nike', 'adidas', 'slide', 'sandal', 'boot', 'heels', 'footwear'],
    ['book', 'textbook', 'novel', 'handout', 'calculus', 'study', 'journal', 'past question'],
    ['food', 'jollof', 'rice', 'chicken', 'shawarma', 'burger', 'pizza', 'meal', 'lunch', 'dinner', 'snack'],
    ['desk', 'table', 'study table', 'bedside', 'chair', 'furniture', 'foldable'],
    ['hostel', 'room', 'accommodation', 'apartment', 'lodge', 'bedspace', 'rent', 'reservation'],
    ['helmet', 'bike', 'bicycle', 'scooter', 'lock', 'motorcycle', 'car', 'vehicle'],
    ['cv', 'resume', 'linkedin', 'career', 'review', 'editing', 'tutor', 'coaching'],
];

// Common typos and corrections
const COMMON_TYPOS: Record<string, string> = {
    'phon': 'phone',
    'fone': 'phone',
    'iphne': 'iphone',
    'ipone': 'iphone',
    'lapto': 'laptop',
    'lptop': 'laptop',
    'laptp': 'laptop',
    'macbok': 'macbook',
    'computr': 'computer',
    'crem': 'cream',
    'craem': 'cream',
    'lotin': 'lotion',
    'skincar': 'skincare',
    'sho': 'shoe',
    'shose': 'shoes',
    'shues': 'shoes',
    'snaker': 'sneaker',
    'clothe': 'clothes',
    'buk': 'book',
    'textbk': 'textbook',
    'jollf': 'jollof',
    'jolof': 'jollof',
    'chiken': 'chicken',
    'hostl': 'hostel',
    'powrbank': 'power bank',
    'powerbnk': 'power bank',
};

const STOP_WORDS = new Set([
    'a', 'an', 'the', 'for', 'and', 'or', 'in', 'on', 'at', 'to', 'of', 'with', 'near', 'my', 'i', 'want', 'need', 'buy', 'find', 'me',
]);

export interface SearchResult {
    id: string;
    seller_id: string;
    dealer_id?: string;
    title: string;
    description: string;
    category: string;
    price: number;
    images: string[];
    status: string;
    location: string | null;
    campus?: string;
    created_at: string;
    condition?: string;
    is_verified_listing?: boolean;
    verification_status?: string;
    seller?: {
        id: string;
        display_name: string;
        is_verified: boolean;
        store_type?: 'physical' | 'online' | 'both';
        university?: string;
    };
    relevanceScore: number;
}

export interface SearchSuggestion {
    label: string;
    query: string;
    type: 'listing' | 'category';
    category?: string;
    price?: number;
    image?: string | null;
    listingId?: string;
}

function singularize(word: string): string {
    if (word.length <= 3) return word;
    if (word.endsWith('ies') && word.length > 4) return word.slice(0, -3) + 'y';
    if (word.endsWith('es') && !word.endsWith('ses') && word.length > 4) return word.slice(0, -2);
    if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
    return word;
}

/**
 * Normalize search query (remove extra punctuation/spaces, lowercase, fix typos)
 */
export function normalizeQuery(query: string): string {
    let normalized = query
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    for (const [typo, correction] of Object.entries(COMMON_TYPOS)) {
        const regex = new RegExp(`\\b${typo}\\b`, 'gi');
        normalized = normalized.replace(regex, correction);
    }

    return normalized;
}

/**
 * Detect matching MarketBridge lowercase categories from query
 */
export function detectCategories(query: string): string[] {
    const normalized = normalizeQuery(query);
    const words = normalized.split(' ').filter(Boolean).map(singularize);
    const matched = new Set<string>();

    for (const [category, terms] of Object.entries(CATEGORY_SYNONYMS)) {
        if (normalized.includes(category) || words.includes(singularize(category))) {
            matched.add(category);
            continue;
        }
        for (const term of terms) {
            const termNorm = term.toLowerCase();
            if (termNorm.includes(' ')) {
                if (normalized.includes(termNorm)) {
                    matched.add(category);
                    break;
                }
            } else if (words.some((w) => w === singularize(termNorm) || (w.length >= 3 && termNorm.startsWith(w)))) {
                matched.add(category);
                break;
            }
        }
    }

    return Array.from(matched);
}

/**
 * Expand a user query into related keywords for semantic matching
 */
function expandQueryTerms(query: string): {
    normalized: string;
    tokens: string[];
    synonyms: string[];
    categories: string[];
} {
    const normalized = normalizeQuery(query);
    const rawTokens = normalized.split(' ').filter((t) => t.length > 0 && !STOP_WORDS.has(t));
    const tokens = Array.from(new Set([
        ...rawTokens,
        ...rawTokens.map(singularize),
    ]));
    const categories = detectCategories(query);

    const synonymSet = new Set<string>();
    for (const cluster of TERM_CLUSTERS) {
        const hit = cluster.some((term) =>
            normalized.includes(term) ||
            tokens.some((t) => t.length >= 3 && (term === t || term.startsWith(t) || singularize(term) === t))
        );
        if (hit) {
            cluster.forEach((term) => synonymSet.add(term));
        }
    }

    // Remove tokens already in direct list so we can weight direct hits higher than synonyms
    tokens.forEach((t) => synonymSet.delete(t));

    return {
        normalized,
        tokens,
        synonyms: Array.from(synonymSet),
        categories,
    };
}

/**
 * Calculate relevance score for a listing against an expanded query
 */
function calculateRelevance(
    listing: any,
    expanded: ReturnType<typeof expandQueryTerms>
): number {
    const titleLower = String(listing.title || '').toLowerCase();
    const descLower = String(listing.description || '').toLowerCase();
    const catLower = String(listing.category || '').toLowerCase();
    const { normalized, tokens, synonyms, categories } = expanded;

    let score = 0;

    // Direct phrase match
    if (titleLower === normalized) score += 140;
    else if (titleLower.startsWith(normalized)) score += 100;
    else if (normalized.length >= 2 && titleLower.includes(normalized)) score += 80;

    if (normalized.length >= 2 && descLower.includes(normalized)) score += 30;

    // Direct token matches
    for (const token of tokens) {
        if (token.length < 2) continue;
        if (titleLower.includes(token)) score += 45;
        if (catLower === token || catLower.includes(token)) score += 40;
        if (descLower.includes(token)) score += 15;
    }

    // Semantic synonym matches (e.g. "cream" -> "skincare" / "moisturizer", "laptop" -> "MacBook")
    for (const syn of synonyms) {
        if (titleLower.includes(syn)) score += 28;
        else if (descLower.includes(syn)) score += 12;
    }

    // Category match (e.g. "laptop" -> "laptops", "cream" -> "beauty")
    if (categories.includes(catLower)) {
        score += 35;
    }

    // Only apply quality boosts if the listing actually matched something
    if (score > 0) {
        if (listing.is_verified_listing) score += 5;
        if (listing.seller?.is_verified) score += 3;
        const created = new Date(listing.created_at).getTime();
        if (Number.isFinite(created)) {
            const daysOld = (Date.now() - created) / (1000 * 60 * 60 * 24);
            if (daysOld < 7) score += 3;
        }
    }

    return score;
}

/**
 * Fetch active listings (with real `listings_dealer_id_fkey` join and safe fallback)
 */
async function fetchActiveListingsPool(params: {
    location?: string;
    minPrice?: number;
    maxPrice?: number;
    limit?: number;
}): Promise<any[]> {
    const supabase = createClient();
    const { location, minPrice, maxPrice, limit = 150 } = params;

    const applyFilters = (q: any) => {
        let query = q.eq('status', 'active');
        if (location && location !== 'Global' && location !== 'all') {
            query = query.ilike('location', `%${location}%`);
        }
        if (minPrice !== undefined && Number.isFinite(minPrice)) {
            query = query.gte('price', minPrice);
        }
        if (maxPrice !== undefined && Number.isFinite(maxPrice)) {
            query = query.lte('price', maxPrice);
        }
        return query;
    };

    const { data, error } = await applyFilters(
        supabase.from('listings').select(`
            *,
            seller:users!listings_dealer_id_fkey(
                id,
                display_name,
                is_verified,
                store_type,
                university
            )
        `)
    )
        .order('created_at', { ascending: false })
        .limit(limit);

    if (!error && data) {
        return data;
    }

    console.warn('[search] Relation query failed, falling back to basic query:', error?.message);
    const { data: fallback, error: fallbackErr } = await applyFilters(
        supabase.from('listings').select('*')
    )
        .order('created_at', { ascending: false })
        .limit(limit);

    if (fallbackErr) {
        console.error('[search] Basic listing query error:', fallbackErr);
        return [];
    }

    return fallback || [];
}

/**
 * Intelligent search with synonym expansion, category inference, typo tolerance,
 * and relevance ranking.
 */
export async function intelligentSearch(params: {
    query: string;
    category?: string;
    location?: string;
    minPrice?: number;
    maxPrice?: number;
    limit?: number;
}): Promise<SearchResult[]> {
    const { query, category, location, minPrice, maxPrice, limit = 50 } = params;
    const expanded = expandQueryTerms(query);
    if (!expanded.normalized) return [];

    const pool = await fetchActiveListingsPool({ location, minPrice, maxPrice, limit: 200 });
    if (pool.length === 0) return [];

    const requestedCat = category && category !== 'All Categories'
        ? category.toLowerCase()
        : null;

    const scored = pool
        .filter((item) => !requestedCat || String(item.category || '').toLowerCase() === requestedCat)
        .map((listing) => ({
            ...listing,
            relevanceScore: calculateRelevance(listing, expanded),
        }))
        .filter((item) => item.relevanceScore > 0)
        .sort((a, b) => b.relevanceScore - a.relevanceScore)
        .slice(0, limit);

    return scored as SearchResult[];
}

/**
 * Get rich search suggestions (categories + matching listings)
 */
export async function getRichSearchSuggestions(query: string, limit: number = 6): Promise<SearchSuggestion[]> {
    if (!query || query.trim().length < 2) return [];

    const expanded = expandQueryTerms(query);
    if (!expanded.normalized) return [];

    const suggestions: SearchSuggestion[] = [];

    // 1. Add matched category shortcuts first (e.g. typing "cream" -> Beauty, "laptop" -> Laptops)
    for (const cat of expanded.categories.slice(0, 2)) {
        const label = cat.charAt(0).toUpperCase() + cat.slice(1);
        suggestions.push({
            label: `Browse ${label}`,
            query: label,
            type: 'category',
            category: label,
        });
    }

    // 2. Add ranked listing matches
    const matches = await intelligentSearch({ query, limit });
    for (const item of matches) {
        if (suggestions.length >= limit + 2) break;
        suggestions.push({
            label: item.title,
            query: item.title,
            type: 'listing',
            category: item.category,
            price: Number(item.price),
            image: item.images?.[0] || null,
            listingId: item.id,
        });
    }

    return suggestions;
}

/**
 * Backwards-compatible string suggestions helper
 */
export async function getSearchSuggestions(query: string, limit: number = 5): Promise<string[]> {
    const rich = await getRichSearchSuggestions(query, limit);
    return rich
        .filter((s) => s.type === 'listing')
        .map((s) => s.label)
        .slice(0, limit);
}

/**
 * Get related/recommended listings based on a listing
 */
export async function getRelatedListings(listingId: string, limit: number = 6): Promise<any[]> {
    const supabase = createClient();

    const { data: currentListing } = await supabase
        .from('listings')
        .select('category, price, title')
        .eq('id', listingId)
        .single();

    if (!currentListing) return [];

    const { data, error } = await supabase
        .from('listings')
        .select(`
            *,
            seller:users!listings_dealer_id_fkey(
                id,
                display_name,
                is_verified,
                university
            )
        `)
        .eq('category', currentListing.category)
        .eq('status', 'active')
        .neq('id', listingId)
        .limit(limit);

    if (error) {
        console.warn('[search] Related listings query failed:', error.message);
        return [];
    }

    return data || [];
}

/**
 * Track search analytics (non-blocking)
 */
export async function trackSearch(params: {
    userId?: string;
    query: string;
    resultsCount: number;
    selectedListingId?: string;
}): Promise<void> {
    const supabase = createClient();

    try {
        await supabase.from('search_analytics').insert({
            user_id: params.userId,
            query: params.query.toLowerCase(),
            results_count: params.resultsCount,
            selected_listing_id: params.selectedListingId,
            searched_at: new Date().toISOString(),
        });
    } catch {
        // Non-critical — never break search
    }
}
