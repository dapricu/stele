fetch('index.html').then(r=>r.text()).then(t=>{document.getElementById('og').append(document.importNode(new DOMParser().parseFromString(t,'text/html').querySelector('.proof svg'),true))});
