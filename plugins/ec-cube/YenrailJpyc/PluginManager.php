<?php

namespace Plugin\YenrailJpyc;

use Eccube\Entity\Delivery;
use Eccube\Entity\Layout;
use Eccube\Entity\Page;
use Eccube\Entity\PageLayout;
use Eccube\Entity\Payment;
use Eccube\Entity\PaymentOption;
use Eccube\Plugin\AbstractPluginManager;
use Plugin\YenrailJpyc\Service\Method\Jpyc;
use Psr\Container\ContainerInterface;

/**
 * Enabling adds the payment method "JPYC" to every delivery method; disabling hides it. It is never deleted, because
 * past orders point at it.
 */
class PluginManager extends AbstractPluginManager
{
    public function enable(array $meta, ContainerInterface $container)
    {
        $em = $container->get('doctrine')->getManager();
        $payment = $em->getRepository(Payment::class)->findOneBy(['method_class' => Jpyc::class]);
        if (!$payment) {
            $last = $em->getRepository(Payment::class)->findOneBy([], ['sort_no' => 'DESC']);
            $payment = (new Payment())
                ->setMethod('JPYC')
                ->setMethodClass(Jpyc::class)
                ->setCharge(0)
                ->setRuleMin(1)
                ->setFixed(true)
                ->setVisible(true)
                ->setSortNo($last ? $last->getSortNo() + 1 : 1);
            $em->persist($payment);
            $em->flush();
            foreach ($em->getRepository(Delivery::class)->findAll() as $delivery) {
                $option = (new PaymentOption())
                    ->setDeliveryId($delivery->getId())
                    ->setDelivery($delivery)
                    ->setPaymentId($payment->getId())
                    ->setPayment($payment);
                $em->persist($option);
            }
        }
        $payment->setVisible(true);
        $em->flush();
        $this->addPages($em);
    }

    /** The pay and waiting pages, with the shop's lower-page layout (its header and footer). */
    private function addPages($em)
    {
        $layout = $em->getRepository(Layout::class)->find(Layout::DEFAULT_LAYOUT_UNDERLAYER_PAGE);
        $pages = ['yenrail_jpyc_pay' => 'JPYCでのお支払い', 'yenrail_jpyc_return' => 'お支払いの確認'];
        foreach ($pages as $route => $name) {
            if ($em->getRepository(Page::class)->findOneBy(['url' => $route])) {
                continue;
            }
            $page = (new Page())
                ->setName($name)
                ->setUrl($route)
                ->setFileName('YenrailJpyc/Resource/template/' . ($route === 'yenrail_jpyc_pay' ? 'pay' : 'waiting'))
                ->setEditType(Page::EDIT_TYPE_DEFAULT)
                ->setMetaRobots('noindex');
            $em->persist($page);
            $em->flush();
            if ($layout) {
                $last = $em->getRepository(PageLayout::class)->findOneBy([], ['sort_no' => 'DESC']);
                $em->persist((new PageLayout())
                    ->setPage($page)->setPageId($page->getId())
                    ->setLayout($layout)->setLayoutId($layout->getId())
                    ->setSortNo($last ? $last->getSortNo() + 1 : 1));
                $em->flush();
            }
        }
    }

    public function disable(array $meta, ContainerInterface $container)
    {
        $em = $container->get('doctrine')->getManager();
        $payment = $em->getRepository(Payment::class)->findOneBy(['method_class' => Jpyc::class]);
        if ($payment) {
            $payment->setVisible(false);
            $em->flush();
        }
    }
}
