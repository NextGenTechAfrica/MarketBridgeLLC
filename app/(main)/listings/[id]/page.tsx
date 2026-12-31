import React, { cache, Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import { createClient } from '@/lib/supabase/server';
import { Metadata } from 'next';
import ListingDetailContent from '@/components/listings/ListingDetailContent';

interface PageProps {
    params: { id: string };
}

// Single cached server fetch shared between generateMetadata and ListingDetailPage
const getListingById = cache(async (id: string) => {
    try {
        const supabase = await createClient();
        const { data, error } = await supabase
            .from('listings')
            .select(`
                *,
                dealer:users!listings_dealer_id_fkey(
                    id,
                    display_name,
                    is_verified,
                    photo_url,
                    store_type,
                    subscription_plan,
                    university
                )
            `)
            .eq('id', id)
            .single();

        if (error || !data) {
            // Fallback without join
            const { data: simpleListing } = await supabase
                .from('listings')
                .select('*')
                .eq('id', id)
                .single();

            if (!simpleListing) return null;
            return {
                ...simpleListing,
                dealer: {
                    id: simpleListing.dealer_id,
                    display_name: 'Verified Seller',
                    is_verified: Boolean(simpleListing.is_verified_listing),
                    university: simpleListing.campus || 'Cosmopolitan University',
                },
            };
        }

        return {
            ...data,
            dealer: data.dealer || {
                id: data.dealer_id,
                display_name: 'Verified Seller',
                is_verified: Boolean(data.is_verified_listing),
                university: data.campus || 'Cosmopolitan University',
            },
        };
    } catch (e) {
        console.error('Server listing fetch failed:', e);
        return null;
    }
});

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
    const listing = await getListingById(params.id);

    if (!listing) {
        return {
            title: 'Listing Not Found | MarketBridge',
        };
    }

    const title = `${listing.title} - ₦${Number(listing.price).toLocaleString()} | MarketBridge`;
    const description = listing.description?.slice(0, 155) || 'Buy and sell securely on MarketBridge marketplace.';
    const imageUrl = listing.images?.[0] || 'https://marketbridgellc.vercel.app/icon.png';

    return {
        title,
        description,
        openGraph: {
            title,
            description,
            images: [{ url: imageUrl }],
            type: 'website',
        },
        twitter: {
            card: 'summary_large_image',
            title,
            description,
            images: [imageUrl],
        },
    };
}

export default async function ListingDetailPage({ params }: PageProps) {
    const listing = await getListingById(params.id);

    const jsonLd = listing
        ? {
              '@context': 'https://schema.org',
              '@type': 'Product',
              name: listing.title,
              image: listing.images || [],
              description: listing.description,
              offers: {
                  '@type': 'Offer',
                  price: listing.price,
                  priceCurrency: 'NGN',
                  availability: listing.status === 'active' ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
              },
          }
        : null;

    return (
        <>
            {jsonLd && (
                <script
                    type="application/ld+json"
                    dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
                />
            )}
            <Suspense
                fallback={
                    <div className="min-h-screen bg-background flex items-center justify-center">
                        <Loader2 className="h-8 w-8 animate-spin text-[#FF6200]" />
                    </div>
                }
            >
                <ListingDetailContent initialListing={listing} />
            </Suspense>
        </>
    );
}
