document.addEventListener('DOMContentLoaded', () => {
  const header = document.getElementById('navbar');
  const menuToggle = document.getElementById('hamburger');
  const navigation = document.getElementById('navLinks');
  const navigationLinks = [...navigation.querySelectorAll('a')];
  const mobileLayout = window.matchMedia('(max-width: 950px)');
  const sections = navigationLinks.map(link => document.querySelector(link.hash));

  function setMenuOpen(open) {
    navigation.classList.toggle('active', open);
    menuToggle.setAttribute('aria-expanded', String(open));
    menuToggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  }

  menuToggle.addEventListener('click', () => {
    const open = !navigation.classList.contains('active');
    setMenuOpen(open);
    if (open) navigationLinks[0].focus();
  });
  navigationLinks.forEach(link => link.addEventListener('click', () => setMenuOpen(false)));
  mobileLayout.addEventListener('change', () => setMenuOpen(false));

  document.addEventListener('click', event => {
    if (navigation.classList.contains('active') && !header.contains(event.target)) setMenuOpen(false);
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && navigation.classList.contains('active')) {
      setMenuOpen(false);
      menuToggle.focus();
    }
  });

  function updateNavigation() {
    header.classList.toggle('scrolled', window.scrollY > 0);
    const readingLine = header.offsetHeight + 45;
    const currentSection = sections.find(section => {
      const bounds = section.getBoundingClientRect();
      return bounds.top <= readingLine && bounds.bottom > readingLine;
    });

    navigationLinks.forEach(link => {
      if (currentSection && link.hash === '#' + currentSection.id) {
        link.setAttribute('aria-current', 'location');
      } else {
        link.removeAttribute('aria-current');
      }
    });
  }

  window.addEventListener('scroll', updateNavigation, { passive: true });
  window.addEventListener('resize', updateNavigation);
  updateNavigation();

  if ('IntersectionObserver' in window) {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const revealObserver = new IntersectionObserver(entries => {
      entries.forEach(({ target, isIntersecting }) => {
        if (!isIntersecting) return;
        revealObserver.unobserve(target);
        if (!reducedMotion.matches) target.classList.add('scroll-revealed');
      });
    }, { rootMargin: '0px 0px -48px 0px' });

    window.addEventListener('scroll', () => {
      document.querySelectorAll('[data-scroll-reveal]').forEach(target => revealObserver.observe(target));
    }, { once: true, passive: true });
  }

  const activityButtons = document.querySelectorAll('.category-tab');
  const activityPanels = document.querySelectorAll('.activities-content');

  activityButtons.forEach(button => {
    button.addEventListener('click', () => {
      activityButtons.forEach(tab => tab.setAttribute('aria-pressed', String(tab === button)));
      activityPanels.forEach(panel => {
        panel.hidden = panel.id !== button.dataset.category;
      });
    });
  });

  const galleryPhotos = [
    ['rooms', 'Palms over the main resort pool'],
    ['rooms', 'Thatched shelter by the resort pool'],
    ['food', 'The open-air resort bar'],
    ['rooms', 'Poolside palms at Pili Beach'],
    ['food', 'Pizza from the resort restaurant'],
    ['food', 'Wood-fired cheese pizza'],
    ['food', 'Pizza with olives'],
    ['food', 'Pizza topped with sliced sausage'],
    ['beach', 'Blue water and the wooden pier'],
    ['beach', 'The sun setting over the sea'],
    ['beach', 'Sparks on the beach after dark'],
    ['beach', 'A floral arch by the shore'],
    ['beach', 'Pili Beach sign and pier'],
    ['beach', 'Paddleboarders off Pili Beach'],
    ['diving', 'A diver at the surface'],
    ['diving', 'Two divers by the water'],
    ['diving', 'Brightly colored reef and fish'],
    ['diving', 'Reef fish among coral'],
    ['diving', 'Coral on a dive off Pili Beach'],
    ['food', 'A chilled drink with a lime garnish'],
    ['food', 'A blue tropical cocktail'],
    ['food', 'A mango shake at Pili Beach'],
    ['food', 'A drink served in a coconut'],
    ['diving', 'Coral and fish on the reef'],
    ['diving', 'Coral on the reef'],
    ['diving', 'Colorful coral below the surface'],
    ['diving', 'A sea turtle and diver'],
    ['diving', 'Reef life off Pili Beach'],
    ['beach', 'A lit beach setup at dusk'],
    ['beach', 'Sunset over the sea']
  ].map(([category, alt], index) => ({
    src: `images/gallery/${index + 1}.jpg`,
    category,
    alt
  }));

  const galleryGrid = document.getElementById('galleryGrid');
  const galleryItems = galleryGrid.querySelectorAll('.gallery-item');
  const galleryFilters = document.querySelectorAll('.gallery-filter-btn');
  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightboxImg');
  const lightboxCounter = document.getElementById('lightboxCounter');
  let lightboxPhotos = galleryPhotos;
  let lightboxIndex = 0;

  galleryFilters.forEach(button => {
    button.addEventListener('click', () => {
      const filter = button.dataset.filter;
      galleryGrid.dataset.filter = filter;
      galleryFilters.forEach(filterButton => filterButton.setAttribute('aria-pressed', String(filterButton === button)));
      galleryItems.forEach(item => {
        item.hidden = filter !== 'all' && item.dataset.category !== filter;
      });
    });
  });

  function updateLightbox() {
    const photo = lightboxPhotos[lightboxIndex];
    lightboxImg.src = photo.src;
    lightboxImg.alt = photo.alt;
    lightboxCounter.textContent = `${lightboxIndex + 1} / ${lightboxPhotos.length}`;
  }

  function openLightbox(source, filter = 'all') {
    lightboxPhotos = filter === 'all' ? galleryPhotos : galleryPhotos.filter(photo => photo.category === filter);
    lightboxIndex = Math.max(0, lightboxPhotos.findIndex(photo => photo.src === source));
    updateLightbox();
    lightbox.showModal();
  }

  function navigateLightbox(direction) {
    lightboxIndex = (lightboxIndex + direction + lightboxPhotos.length) % lightboxPhotos.length;
    updateLightbox();
  }

  galleryItems.forEach(item => {
    item.addEventListener('click', () => openLightbox(item.querySelector('img').getAttribute('src'), galleryGrid.dataset.filter));
  });

  document.getElementById('galleryViewAll').addEventListener('click', () => openLightbox());
  document.getElementById('lightboxPrev').addEventListener('click', () => navigateLightbox(-1));
  document.getElementById('lightboxNext').addEventListener('click', () => navigateLightbox(1));
  document.getElementById('lightboxClose').addEventListener('click', () => lightbox.close());
  lightbox.addEventListener('click', event => {
    if (event.target === lightbox) lightbox.close();
  });

  const roomModal = document.getElementById('roomModal');
  const roomModalContent = roomModal.querySelector('.room-modal-content');
  const roomModalDetails = roomModal.querySelector('.room-modal-details');
  const roomCarouselWrapper = document.getElementById('roomCarouselWrapper');
  const roomCarouselDots = document.getElementById('roomCarouselDots');
  const roomCarouselCounter = document.getElementById('roomCarouselCounter');
  let currentRoomSlide = 0;
  let totalRoomSlides = 0;

  const roomsData = {
    'lion': {
      name: 'Lion Villa',
      promotionId: 'habagat',
      promoPrice: '₱5,000 - ₱6,000',
      capacity: '7\u201310 guests',
      description: 'The three-bedroom Lion Villa sits right on the shore. It has a private terrace and direct beach access, with room for families or groups of up to ten.',
      images: [
        'images/rooms/lion/1.jpg',
        'images/rooms/lion/2.jpg',
        'images/rooms/lion/3.jpg',
        'images/rooms/lion/4.jpg',
        'images/rooms/lion/5.jpg'
      ],
      inclusions: [
        'Daily breakfast for guests',
        'Direct beachfront access',
        'Free use of swimming pool',
        'Complimentary welcome drinks',
        'Daily housekeeping service',
        'Free Wi-Fi access',
        'Parking space included',
        'Beach towels provided'
      ],
      amenities: [
        '3 Bedrooms',
        'Private Bathroom',
        'Beachfront',
        'Air Conditioning',
        'Cable TV',
        'Mini Kitchen',
        'Pool Access',
        'Free Wi-Fi'
      ]
    },
    'lizard': {
      name: 'Lizard Bungalow',
      promotionId: 'habagat',
      promoPrice: '₱3,000 - ₱3,500',
      capacity: '2\u20135 guests',
      description: 'The Lizard Bungalow has one bedroom and opens onto the pool area, where coconut palms shade the grounds.',
      images: [
        'images/rooms/lizard/1.jpg',
        'images/rooms/lizard/2.jpg',
        'images/rooms/lizard/3.jpg',
        'images/rooms/lizard/4.jpg'
      ],
      inclusions: [
        'Daily breakfast for guests',
        'Direct poolside access',
        'Free use of swimming pool',
        'Complimentary welcome drinks',
        'Daily housekeeping service',
        'Free Wi-Fi access',
        'Parking space included',
        'Pool towels provided'
      ],
      amenities: [
        '1 Bedroom',
        'Private Bathroom',
        'Poolside',
        'Air Conditioning',
        'Cable TV',
        'Free Wi-Fi'
      ]
    },
    'turtle': {
      name: 'Turtle Bungalow',
      promotionId: 'habagat',
      promoPrice: '₱2,000 - ₱2,500',
      capacity: '2\u20134 guests',
      description: 'The Turtle Bungalow is set among the resort gardens, a short walk from the pool and the beach.',
      images: [
        'images/rooms/turtle/1.jpg',
        'images/rooms/turtle/2.jpg',
        'images/rooms/turtle/3.jpg',
        'images/rooms/turtle/4.jpg',
        'images/rooms/turtle/5.jpg'
      ],
      inclusions: [
        'Daily breakfast for guests',
        'Garden view terrace',
        'Free use of swimming pool',
        'Complimentary welcome drinks',
        'Daily housekeeping service',
        'Free Wi-Fi access',
        'Parking space included',
        'Beach access included'
      ],
      amenities: [
        '1 Bedroom',
        'Private Bathroom',
        'Garden View',
        'Air Conditioning',
        'Free Wi-Fi'
      ]
    },
    'shark': {
      name: 'Shark Villa',
      promotionId: 'habagat',
      promoPrice: '₱5,000 - ₱6,000',
      capacity: '5\u20137 guests',
      description: 'The Shark Villa has two bedrooms and opens directly onto the pool area. It sleeps up to seven guests.',
      images: [
        'images/rooms/shark/1.jpg',
        'images/rooms/shark/2.jpg',
        'images/rooms/shark/3.jpg',
        'images/rooms/shark/4.jpg',
        'images/rooms/shark/5.jpg'
      ],
      inclusions: [
        'Daily breakfast for guests',
        'Direct poolside access',
        'Free use of swimming pool',
        'Complimentary welcome drinks',
        'Daily housekeeping service',
        'Free Wi-Fi access',
        'Parking space included',
        'Pool towels provided'
      ],
      amenities: [
        '2 Bedrooms',
        'Private Bathroom',
        'Poolside',
        'Air Conditioning',
        'Cable TV',
        'Mini Kitchen',
        'Free Wi-Fi'
      ]
    },
    'stingray': {
      name: 'Stingray Bungalow',
      promotionId: 'habagat',
      promoPrice: '₱2,500 - ₱3,000',
      capacity: '2\u20135 guests',
      description: 'The Stingray Bungalow sleeps up to five in the garden area, with the pool and beach within easy reach.',
      images: [
        'images/rooms/stingray/2.jpg',
        'images/rooms/stingray/1.jpg',
        'images/rooms/stingray/3.jpg',
        'images/rooms/stingray/4.jpg',
        'images/rooms/stingray/5.jpg'
      ],
      inclusions: [
        'Daily breakfast for guests',
        'Garden view setting',
        'Free use of swimming pool',
        'Complimentary welcome drinks',
        'Daily housekeeping service',
        'Free Wi-Fi access',
        'Parking space included',
        'Beach access included'
      ],
      amenities: [
        '1 Bedroom',
        'Private Bathroom',
        'Garden View',
        'Air Conditioning',
        'Free Wi-Fi'
      ]
    },
    'gecko': {
      name: 'Gecko Bungalow',
      promotionId: 'habagat',
      promoPrice: '₱2,000 - ₱2,500',
      capacity: '2\u20134 guests',
      description: 'The Gecko Bungalow has one bedroom in the resort gardens. Guests have access to the pool, beach, and water activities.',
      images: [
        'images/rooms/gecko/3.jpg',
        'images/rooms/gecko/2.jpg',
        'images/rooms/gecko/1.jpg',
        'images/rooms/gecko/4.jpg',
        'images/rooms/gecko/5.jpg'
      ],
      inclusions: [
        'Daily breakfast for guests',
        'Garden view setting',
        'Free use of swimming pool',
        'Complimentary welcome drinks',
        'Daily housekeeping service',
        'Free Wi-Fi access',
        'Parking space included',
        'Beach access included'
      ],
      amenities: [
        '1 Bedroom',
        'Private Bathroom',
        'Garden View',
        'Air Conditioning',
        'Free Wi-Fi'
      ]
    }
  };

  // ---- Seasonal offers and their associated room rates ----
  let promotionTimer;

  function refreshPromotions() {
    const now = new Date();
    PiliPromotions.refreshPage(document, roomsData, now);

    // Recheck at the next change, including tabs left open across midnight.
    // The daily cap also avoids browsers' maximum timeout duration.
    window.clearTimeout(promotionTimer);
    const nextChange = PiliPromotions.getNextChange(now);
    if (nextChange !== null) {
      promotionTimer = window.setTimeout(refreshPromotions, Math.min(nextChange - now.getTime(), 86400000));
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshPromotions();
  });
  window.addEventListener('pageshow', refreshPromotions);

  function openRoomModal(roomId) {
    const room = roomsData[roomId];
    document.getElementById('roomModalTitle').textContent = room.name;
    roomModal.dataset.roomId = roomId;
    PiliPromotions.renderRoomPrice(document.getElementById('roomModalPrice'), room);
    document.getElementById('roomModalCapacity').textContent = room.capacity;
    document.getElementById('roomModalDescription').textContent = room.description;

    document.getElementById('roomModalInclusions').innerHTML = room.inclusions.map(item =>
      `<li>${item}</li>`
    ).join('');
    document.getElementById('roomModalAmenities').innerHTML = room.amenities.map(amenity =>
      `<span class="room-amenity-tag">${amenity}</span>`
    ).join('');

    totalRoomSlides = room.images.length;
    currentRoomSlide = 0;
    roomCarouselWrapper.innerHTML = room.images.map((src, index) =>
      `<img src="${src}" alt="${room.name}, photo ${index + 1}" decoding="async">`
    ).join('');
    roomCarouselDots.innerHTML = room.images.map((_, index) =>
      `<button class="room-carousel-dot" type="button" data-slide="${index}" aria-label="Room photo ${index + 1}"></button>`
    ).join('');

    updateRoomCarousel();
    roomModal.classList.add('active');
    roomModal.showModal();
    roomModalContent.scrollTop = 0;
    roomModalDetails.scrollTop = 0;
  }

  function updateRoomCarousel() {
    roomCarouselWrapper.style.transform = `translateX(-${currentRoomSlide * 100}%)`;
    roomCarouselCounter.textContent = `${currentRoomSlide + 1} / ${totalRoomSlides}`;
    [...roomCarouselDots.children].forEach((dot, index) => {
      const isCurrent = index === currentRoomSlide;
      dot.classList.toggle('active', isCurrent);
      dot.setAttribute('aria-pressed', String(isCurrent));
      roomCarouselWrapper.children[index].setAttribute('aria-hidden', String(!isCurrent));
    });
  }

  function navigateRoomCarousel(direction) {
    currentRoomSlide = (currentRoomSlide + direction + totalRoomSlides) % totalRoomSlides;
    updateRoomCarousel();
  }

  roomCarouselDots.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    currentRoomSlide = Number(button.dataset.slide);
    updateRoomCarousel();
  });

  document.querySelectorAll('.room-detail-button').forEach(button => {
    button.addEventListener('click', () => openRoomModal(button.closest('[data-room-id]').dataset.roomId));
  });
  document.getElementById('roomCarouselPrev').addEventListener('click', () => navigateRoomCarousel(-1));
  document.getElementById('roomCarouselNext').addEventListener('click', () => navigateRoomCarousel(1));
  document.getElementById('roomModalClose').addEventListener('click', () => roomModal.close());
  roomModal.addEventListener('click', event => {
    if (event.target === roomModal) roomModal.close();
  });
  roomModal.addEventListener('close', () => {
    if (!roomModal.open) roomModal.classList.remove('active');
  });

  function handlePhotoKeys(dialog, navigate) {
    dialog.addEventListener('keydown', event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        navigate(event.key === 'ArrowLeft' ? -1 : 1);
      }
    });
  }

  handlePhotoKeys(roomModal, navigateRoomCarousel);
  handlePhotoKeys(lightbox, navigateLightbox);
  refreshPromotions();
});
